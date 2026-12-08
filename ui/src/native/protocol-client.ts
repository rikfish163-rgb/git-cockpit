export const LEASE_MS = 35_000;
export const CHUNK_TIMEOUT_MS = 12_000;
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNKS = 4096;
const REQUEST_TIMEOUT_MS = 120_000;

type Fields = Record<string, unknown>;
interface Envelope { id: string; navGen: number }
interface Reply extends Envelope { ok: boolean; result?: unknown; error?: unknown }
interface Chunk extends Envelope { index: number; total: number; data: string }
export type Push = { navGen: number; event: 'pushSummary' | 'heartbeat'; data?: unknown };
export interface NativeBridge {
  receiveReply: (message: unknown) => void;
  receiveChunk: (message: unknown) => void;
  receivePush: (message: unknown) => void;
  dispose: () => void;
}

export class NativeError extends Error {
  constructor(message: string, readonly code = '', readonly details: Fields = {}) {
    super(message);
  }
}

export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function decode(message: unknown): Fields {
  if (typeof message !== 'string') return fields(message);
  try {
    return fields(JSON.parse(message));
  } catch {
    return {};
  }
}

interface Pending {
  op: string;
  resolve: (result: unknown) => void;
  reject: (error: NativeError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Assembly {
  total: number;
  bytes: number;
  parts: Map<number, string>;
  timer: ReturnType<typeof setTimeout>;
}

interface ProtocolOptions {
  send: (wire: string) => void;
  onPush: (push: Push) => void;
  onDispose: () => void;
  clock?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
}

// Requests use {id, navGen, conversationId, op, params}. Chunks carry fragments
// of a serialized Reply, with zero-based indexes and the same id and generation.
export function createProtocol({ send, onPush, onDispose, clock = globalThis }: ProtocolOptions) {
  const pending = new Map<string, Pending>();
  const assemblies = new Map<string, Assembly>();
  const encoder = new TextEncoder();
  let bufferedBytes = 0;
  let lease: ReturnType<typeof setTimeout>;
  let navGen = 0;
  let conversationId: string | null = null;
  let nextId = 0;
  let capabilityId: string | undefined;
  let disposed = false;

  function dropAssembly(id: string) {
    const assembly = assemblies.get(id);
    if (!assembly) return;
    clock.clearTimeout(assembly.timer);
    assemblies.delete(id);
    bufferedBytes -= assembly.bytes;
  }

  function take(id: string) {
    dropAssembly(id);
    const request = pending.get(id);
    if (!request) return;
    clock.clearTimeout(request.timer);
    pending.delete(id);
    return request;
  }

  function fail(id: string, error: NativeError) {
    take(id)?.reject(error);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clock.clearTimeout(lease);
    for (const id of pending.keys()) fail(id, new NativeError('原生工作台已关闭', 'DISPOSED'));
    onDispose();
  }

  function renewLease() {
    clock.clearTimeout(lease);
    lease = clock.setTimeout(dispose, LEASE_MS);
  }

  function belongs(message: Fields): message is Fields & Envelope {
    return !disposed && message.navGen === navGen && typeof message.id === 'string' && pending.has(message.id);
  }

  function receiveReply(wire: unknown) {
    const message = decode(wire);
    if (!belongs(message) || typeof message.ok !== 'boolean') return;
    const reply = message as unknown as Reply;
    renewLease();
    const request = take(reply.id);
    if (reply.ok) {
      const capability = fields(reply.result).capabilityId;
      if (request?.op === 'bind' && typeof capability === 'string') capabilityId = capability;
      request?.resolve(reply.result);
      return;
    }
    const error = fields(reply.error);
    request?.reject(new NativeError(
      typeof reply.error === 'string' ? reply.error : String(error.message ?? message.reason ?? message.message ?? '操作失败'),
      String(error.code ?? message.code ?? ''),
      { ...message, ...error, ...fields(error.details) },
    ));
  }

  function receiveChunk(wire: unknown) {
    const message = decode(wire);
    if (!belongs(message)) return;
    const { id, index, total, data } = message as unknown as Chunk;
    if (!Number.isInteger(total) || total < 1 || total > MAX_CHUNKS ||
        !Number.isInteger(index) || index < 0 || index >= total || typeof data !== 'string') {
      fail(id, new NativeError('收到无效的响应分片', 'BAD_CHUNK'));
      return;
    }
    let assembly = assemblies.get(id);
    if (!assembly) {
      assembly = {
        total, bytes: 0, parts: new Map(),
        timer: clock.setTimeout(() => fail(id, new NativeError('响应分片接收超时', 'CHUNK_TIMEOUT')), CHUNK_TIMEOUT_MS),
      };
      assemblies.set(id, assembly);
    }
    if (assembly.total !== total || (assembly.parts.has(index) && assembly.parts.get(index) !== data)) {
      fail(id, new NativeError('响应分片不一致', 'BAD_CHUNK'));
      return;
    }
    if (assembly.parts.has(index)) return;
    const bytes = data.length > MAX_CHUNK_BYTES ? Infinity : encoder.encode(data).byteLength;
    if (bufferedBytes + bytes > MAX_CHUNK_BYTES) {
      fail(id, new NativeError('响应超出分片大小上限', 'CHUNK_LIMIT'));
      return;
    }
    assembly.parts.set(index, data);
    assembly.bytes += bytes;
    bufferedBytes += bytes;
    if (assembly.parts.size === total) {
      const joined = Array.from({ length: total }, (_, part) => assembly.parts.get(part)).join('');
      const reply = decode(joined);
      if (reply.id !== id || reply.navGen !== navGen || typeof reply.ok !== 'boolean') {
        fail(id, new NativeError('分片响应与请求不匹配', 'BAD_CHUNK'));
        return;
      }
      receiveReply(reply);
    } else {
      renewLease();
    }
  }

  function receivePush(wire: unknown) {
    const message = decode(wire);
    if (disposed || message.navGen !== navGen ||
        (message.event !== 'pushSummary' && message.event !== 'heartbeat')) return;
    renewLease();
    if (message.event === 'heartbeat' && capabilityId) {
      // The bridge's push is a reminder; the reply to our heartbeat renews its lease.
      void request('heartbeat').catch(() => {});
    }
    onPush(message as unknown as Push);
  }

  function navigate(nextConversation: string | null) {
    navGen += 1;
    conversationId = nextConversation;
    capabilityId = undefined;
    for (const id of pending.keys()) fail(id, new NativeError('会话已切换', 'STALE_NAV'));
    return navGen;
  }

  function request<T>(op: string, params: Fields = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (disposed) {
        reject(new NativeError('原生工作台已关闭', 'DISPOSED'));
        return;
      }
      const id = String(++nextId);
      pending.set(id, {
        op, resolve: result => resolve(result as T), reject,
        timer: clock.setTimeout(() => fail(id, new NativeError('等待后端响应超时', 'REQUEST_TIMEOUT')), REQUEST_TIMEOUT_MS),
      });
      try {
        send(JSON.stringify({ id, navGen, conversationId, capabilityId, op, params }));
      } catch (error) {
        fail(id, new NativeError(error instanceof Error ? error.message : String(error), 'BRIDGE_UNAVAILABLE'));
      }
    });
  }

  renewLease();
  const bridge: NativeBridge = { receiveReply, receiveChunk, receivePush, dispose };
  return { bridge, navigate, request, get navGen() { return navGen; } };
}
