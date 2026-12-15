import { appRevealUrl, type DesktopProduct } from '../constants/product.ts';

export type SignInApp = Pick<DesktopProduct, 'productName' | 'protocolScheme'>;

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 78 80" fill="none" aria-hidden="true"><path d="M66.8902 16.1017C58.2694 3.86669 46.1739 -0.690239 29.9182 2.17749C21.3995 3.67813 13.4602 9.555 8.67934 17.9009C3.93974 26.1701 2.98514 35.6533 6.05714 43.9166C9.31574 52.6868 16.7168 58.4752 24.2299 63.4231C25.7973 64.4562 26.1351 65.7172 26.3551 68.9896C26.5221 71.4625 26.799 75.6011 30.6842 77.7204C31.8176 78.3372 33.0648 78.6515 34.3946 78.6515C37.0796 78.6515 39.4033 77.3649 40.5189 76.7482C47.1049 73.1046 68.8878 59.7147 72.6453 40.4027C74.3444 31.6679 70.9797 21.9019 66.8922 16.1017H66.8902Z" fill="white"/><path d="M37.4214 71.154C28.7888 75.929 36.787 64.0397 27.7458 58.0843C21.6372 54.0616 14.788 49.0568 12.0499 41.6911C6.74463 27.4192 17.5438 10.8473 31.028 8.47262C45.1977 5.97613 54.6946 9.8947 61.6635 19.7844C65.2089 24.8167 67.6013 32.8365 66.3658 39.1828C63.6906 52.9341 49.073 64.7075 37.4214 71.154Z" fill="#69A3FF"/><path d="M52.7244 29.2638C53.4665 28.5217 54.6697 28.5217 55.4119 29.2638C56.154 30.0059 56.154 31.2091 55.4119 31.9513L49.2589 38.1042L46.5715 35.4167L52.7244 29.2638Z" fill="#D5E5FF"/><path d="M55.4119 38.8821C56.154 39.6242 56.154 40.8274 55.4119 41.5696C54.6698 42.3117 53.4665 42.3117 52.7244 41.5696L46.5715 35.4166L49.259 32.7292L55.4119 38.8821Z" fill="#D5E5FF"/></svg>`;

const STYLE = `:root{color-scheme:light dark;--bg:oklch(.985 0 0);--fg:oklch(.145 0 0);--muted:oklch(.545 0 0);--primary:oklch(.5621 .1983 259.59);--primary-fg:oklch(.985 0 0);--ring:oklch(.26 0 0/50%)}
@media (prefers-color-scheme:dark){:root{--bg:oklch(.21 0 0);--fg:oklch(.985 0 0);--muted:oklch(.708 0 0);--primary:#69a3ff;--primary-fg:oklch(.205 0 0);--ring:oklch(.79 0 0/50%)}}
*{box-sizing:border-box;margin:0}
body{display:flex;min-height:100svh;padding:3rem 1.5rem;background:var(--bg);color:var(--fg);font-family:"Inter Variable",Inter,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{display:flex;flex-direction:column;align-items:center;width:100%;max-width:24rem;margin:auto;text-align:center}
svg{width:3rem;height:3rem;overflow:visible;filter:drop-shadow(0 2px 2px rgb(0 0 0/10%))}
h1{margin-top:1rem;font-size:1.5rem;line-height:2rem;font-weight:500;letter-spacing:-.025em;text-wrap:balance}
p{margin-top:.5rem;font-size:.875rem;line-height:1.25rem;color:var(--muted);text-wrap:pretty;overflow-wrap:anywhere}
a{display:flex;align-items:center;justify-content:center;width:100%;height:2.75rem;margin-top:2rem;border-radius:.625rem;background:var(--primary);color:var(--primary-fg);font:500 .875rem/1.25rem "JetBrains Mono Variable","JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;text-transform:uppercase;text-decoration:none}
a:hover{background:color-mix(in oklab,var(--primary) 85%,var(--fg))}
a:active{transform:translateY(1px)}
a:focus-visible{outline:3px solid var(--ring)}`;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(heading: string, app: SignInApp | undefined, reason?: string): string {
  const detail = reason === undefined ? '' : `<p>${escapeHtml(reason)}</p>`;
  const openApp =
    app === undefined ? '' : `<a href="${appRevealUrl(app.protocolScheme)}">Open app</a>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO)}">
<style>${STYLE}</style></head>
<body><main>${LOGO}<h1>${heading}</h1>${detail}${openApp}</main></body></html>`;
}

export function authorizationReceivedPage(app: SignInApp | undefined): string {
  return page(
    app === undefined ? 'Return to your terminal' : `Continue in ${app.productName}`,
    app,
  );
}

export function signInFailedPage(reason: string, app: SignInApp | undefined): string {
  return page('Sign-in failed', app, reason);
}
