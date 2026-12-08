const OVERVIEW_PANEL = '[data-testid="overview-panel"]';
const OVERVIEW_OVERLAY = '[data-testid="overview-panel-host-overlay"]';
const OVERVIEW_ROW = '[data-testid^="overview-panel-row-"]';
const CUSTOMIZE = '[data-testid="overview-panel-customize-trigger"]';
const EXCLUDED = '[data-git-cockpit-root], [data-agy-powertools-root]';
const SIDE_COMPOSER = [
  'aside', '[role="complementary"]', '[role="dialog"]', '[aria-modal="true"]',
  '[data-testid*="sidebar"]', '[data-testid*="side-panel"]', '[data-testid*="side-chat"]',
  '[data-testid*="subagent"]', '[data-testid*="sub-agent"]', '[data-testid*="agent-card"]',
  '[data-testid*="secondary-conversation"]',
].join(', ');
const MODEL = '[data-testid="model-selector-trigger"]';
const COMPOSER = '.surface-composer-card';
export const NATIVE_MENU = '[role="menu"], [role="listbox"][data-state="open"]';

export function hasVisibleNativeMenu(doc: Document = document) {
  return [...doc.querySelectorAll(NATIVE_MENU)].some(node => !node.closest(EXCLUDED) && visible(node));
}

export interface Anchor {
  parent: Element;
  before: Element | null;
}

function style(element: Element) {
  return element.ownerDocument.defaultView?.getComputedStyle(element);
}

function visible(element: Element, rect = element.getBoundingClientRect()) {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.hasAttribute('inert') ||
        node.getAttribute('aria-hidden') === 'true' || node.getAttribute('data-state') === 'closed') return false;
    const css = style(node);
    if (css && (css.display === 'none' || css.visibility === 'hidden' || css.visibility === 'collapse' ||
        css.contentVisibility === 'hidden' || css.opacity === '0')) return false;
  }
  const view = element.ownerDocument.defaultView;
  return rect.height > 0 && rect.width > 0 && (!view ||
    (rect.bottom > 0 && rect.right > 0 && rect.top < view.innerHeight && rect.left < view.innerWidth));
}

function contentVisible(element: Element) {
  const css = style(element);
  return css?.display !== 'none' && css?.visibility !== 'hidden';
}

function overviewContent(panel: Element): Anchor | null {
  const rows = [...panel.querySelectorAll(OVERVIEW_ROW)].filter(row =>
    !row.closest(EXCLUDED) && !row.closest(CUSTOMIZE) &&
    !row.parentElement?.closest(OVERVIEW_ROW) && contentVisible(row));
  const first = rows[0];
  if (first) {
    let parent = first.parentElement;
    while (parent && !rows.every(row => parent?.contains(row))) parent = parent.parentElement;
    if (!parent || !panel.contains(parent)) return null;
    let last = rows[rows.length - 1];
    while (last.parentElement && last.parentElement !== parent) last = last.parentElement;
    return { parent, before: last.nextElementSibling };
  }
  const scroll = [panel, ...panel.querySelectorAll('div, section')].find(node =>
    !node.closest(EXCLUDED) && !node.closest(CUSTOMIZE) && contentVisible(node) &&
    /^(auto|scroll|overlay)$/.test(style(node)?.overflowY ?? ''));
  const parent = scroll ?? panel;
  return { parent, before: parent.firstElementChild };
}

export function findOverviewAnchor(doc: Document = document): Anchor | null {
  const panels = [...doc.querySelectorAll(OVERVIEW_PANEL)].filter(panel => {
    if (panel.closest(EXCLUDED)) return false;
    const rect = panel.getBoundingClientRect();
    return rect.width >= 160 && rect.height >= 80 && visible(panel, rect);
  });
  // During the handoff, mount only in the floating overview.
  const panel = panels.find(node => node.closest(OVERVIEW_OVERLAY)) ??
    panels.find(node => node.contains(doc.activeElement)) ?? panels[0];
  return panel ? overviewContent(panel) : null;
}

export function findMainComposerAnchor(doc: Document = document): Anchor | null {
  const candidates: Anchor[] = [];
  for (const card of doc.querySelectorAll(COMPOSER)) {
    if (card.parentElement?.closest(COMPOSER) || card.closest(EXCLUDED) ||
        card.closest(SIDE_COMPOSER) || !visible(card)) continue;
    const selector = [...card.querySelectorAll(MODEL)].find(node =>
      node.closest(COMPOSER) === card && !node.closest(EXCLUDED) && !node.closest(SIDE_COMPOSER) && visible(node));
    if (!selector) continue;
    let child = selector;
    for (let parent = child.parentElement; parent && card.contains(parent); parent = child.parentElement) {
      const css = style(parent);
      if (css && /^(flex|inline-flex)$/.test(css.display) && /^(row|row-reverse)$/.test(css.flexDirection)) {
        candidates.push({ parent, before: child.nextElementSibling });
        break;
      }
      child = parent;
    }
  }
  if (candidates.length === 1) return candidates[0];
  const main = candidates.filter(anchor => anchor.parent.closest('main, [role="main"]'));
  return main.length === 1 ? main[0] : null;
}

export function conversationFromPath(pathname: string): string | null {
  const match = /^\/c\/([^/]+)/.exec(pathname);
  return match?.[1] ?? null;
}
