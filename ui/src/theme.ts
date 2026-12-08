export function syncThemeFromRoot(): 'light' | 'dark' {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, var(--color-background-primary, #f7f7f8))';
  document.documentElement.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();

  const nums = (c.match(/[\d.]+/g) || []).map(Number);
  let theme: 'light' | 'dark' = 'light';
  if (nums.length >= 3) {
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    theme = lum < 0.5 ? 'dark' : 'light';
  } else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    theme = 'dark';
  }
  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
  }
  return theme;
}

export function observeThemeChanges(): () => void {
  syncThemeFromRoot();
  const observer = new MutationObserver(() => {
    syncThemeFromRoot();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class', 'data-theme'],
  });
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  const onMedia = () => syncThemeFromRoot();
  media?.addEventListener?.('change', onMedia);
  return () => {
    observer.disconnect();
    media?.removeEventListener?.('change', onMedia);
  };
}
