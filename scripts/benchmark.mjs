import { execFileRaw } from '../core/git-runner.mjs';
import { getDraftMessage, getRepoSummary, getRepoSnapshot, invalidateRepoSnapshot } from '../core/repo-service.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoPath = resolve(process.argv[2] || joinDefault());

function joinDefault() {
  return resolve(__dirname, '..');
}

async function runNaiveSequential(cwd) {
  const started = performance.now();
  await execFileRaw('git', ['rev-parse', '--show-toplevel'], { cwd });
  await execFileRaw('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, allowExitCodes: [0, 128] });
  await execFileRaw('git', ['status', '--short'], { cwd });
  await execFileRaw('git', ['branch', '-vv'], { cwd });
  await execFileRaw('git', ['branch', '-r'], { cwd });
  await execFileRaw('git', ['tag', '--list'], { cwd });
  await execFileRaw('git', ['worktree', 'list'], { cwd });
  await execFileRaw('git', ['stash', 'list'], { cwd });
  await execFileRaw('git', ['remote', '-v'], { cwd });
  await execFileRaw('git', ['log', '-n', '60', '--oneline', '--decorate'], { cwd, allowExitCodes: [0, 128] });
  return performance.now() - started;
}

const RUNS = 5;
const naiveTimes = [];
const coldTimes = [];
const warmTimes = [];
const draftTimes = [];
const summaryTimes = [];
const summarySizes = [];
const SUMMARY_BUDGET = 32 * 1024;

// Warm up capability probe
await getRepoSnapshot(repoPath, { force: true });

for (let i = 0; i < RUNS; i++) {
  naiveTimes.push(await runNaiveSequential(repoPath));

  invalidateRepoSnapshot(repoPath);
  const tCold = performance.now();
  await getRepoSnapshot(repoPath, { force: true });
  coldTimes.push(performance.now() - tCold);

  const tWarm = performance.now();
  await getRepoSnapshot(repoPath, { force: false });
  warmTimes.push(performance.now() - tWarm);

  const tSummary = performance.now();
  const summary = await getRepoSummary(repoPath, { force: true });
  summaryTimes.push(performance.now() - tSummary);
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary));
  if (summaryBytes >= SUMMARY_BUDGET) {
    throw new Error(`Summary exceeded byte budget: ${summaryBytes} >= ${SUMMARY_BUDGET}`);
  }
  summarySizes.push(summaryBytes);

  const tDraft = performance.now();
  await getDraftMessage(repoPath);
  draftTimes.push(performance.now() - tDraft);
}

const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
const naiveAvg = avg(naiveTimes);
const coldAvg = avg(coldTimes);
const warmAvg = avg(warmTimes);
const draftAvg = avg(draftTimes);

console.log(`\nGit Cockpit Benchmark (${repoPath}, ${RUNS} runs average):`);
console.log(`  1. Naive sequential git commands (10 calls) : ${naiveAvg.toFixed(2)} ms`);
console.log(`  2. Git Cockpit Tier-1 Cold Snapshot         : ${coldAvg.toFixed(2)} ms (${(naiveAvg / coldAvg).toFixed(1)}x faster)`);
console.log(`  3. Git Cockpit Hot Snapshot (SWR/ETag hit)  : ${warmAvg.toFixed(3)} ms (${Math.round(naiveAvg / Math.max(warmAvg, 0.01))}x faster)`);
console.log(`  4. Heuristic Commit/PR Draft Generation     : ${draftAvg.toFixed(2)} ms`);
console.log(`  5. Repo Summary                            : ${avg(summaryTimes).toFixed(2)} ms, ${Math.max(...summarySizes)} bytes max (budget < ${SUMMARY_BUDGET})\n`);
