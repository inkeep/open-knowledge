import { PREVIEW_HEIGHT_MESSAGE, PREVIEW_THEME_MESSAGE } from './html-preview-protocol';

const BASE =
  '*{box-sizing:border-box}html,body{margin:0}body{background:transparent;color:var(--foreground);font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5}';

const LIGHT =
  '--background:oklch(1 0 0);--foreground:oklch(0.145 0 0);--card:oklch(1 0 0);--card-foreground:oklch(0.145 0 0);--muted:oklch(0.97 0 0);--muted-foreground:oklch(0.545 0 0);--border:oklch(0.922 0 0);--primary:oklch(0.5621 0.1983 259.59);--accent-soft:#e6efff;--accent-ink:#00245d;--chart-1:oklch(0.62 0.19 259);--chart-2:oklch(0.58 0.14 145);--chart-3:oklch(0.62 0.15 70);--chart-4:oklch(0.55 0.18 290);--chart-5:oklch(0.58 0.21 25);--radius:0.625rem;color-scheme:light';

const DARK =
  '--background:oklch(0.21 0 0);--foreground:oklch(0.985 0 0);--card:oklch(0.245 0 0);--card-foreground:oklch(0.985 0 0);--muted:oklch(0.3 0 0);--muted-foreground:oklch(0.708 0 0);--border:oklch(1 0 0 / 0.14);--primary:#69a3ff;--accent-soft:#12233f;--accent-ink:#9ec3ff;--chart-1:oklch(0.72 0.14 259);--chart-2:oklch(0.73 0.13 145);--chart-3:oklch(0.77 0.14 70);--chart-4:oklch(0.72 0.16 290);--chart-5:oklch(0.72 0.2 25);--radius:0.625rem;color-scheme:dark';

const THEME_CSS = `:root{${LIGHT}}@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK}}}:root[data-theme="dark"]{${DARK}}:root[data-theme="light"]{${LIGHT}}`;

const BRIDGE = `
(() => {
  if (parent === window) return;
  const post = () => parent.postMessage({
    type: '${PREVIEW_HEIGHT_MESSAGE}',
    height: document.documentElement.scrollHeight
  }, '*');
  addEventListener('load', post);
  addEventListener('resize', post);
  if (window.ResizeObserver) new ResizeObserver(post).observe(document.body);
  let ticks = 0;
  const announce = setInterval(() => {
    post();
    if (++ticks === 240) clearInterval(announce);
  }, 250);
  addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.type !== '${PREVIEW_THEME_MESSAGE}') return;
    clearInterval(announce);
    const { theme } = event.data;
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    post();
  });
  post();
})();
`;

export function renderHtmlPreview(markup: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Interactive preview</title><style>${THEME_CSS}${BASE}</style></head><body>${markup}<script>${BRIDGE}</script></body></html>`;
}
