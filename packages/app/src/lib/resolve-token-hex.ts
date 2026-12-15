import { cssColorToHex } from './css-color-to-hex';

export function resolveTokenHex(token: string): string | null {
  const probe = document.createElement('span');
  probe.style.display = 'none';
  probe.style.backgroundColor = `var(${token})`;
  document.body.appendChild(probe);
  try {
    const resolved = getComputedStyle(probe).backgroundColor;
    if (!resolved || resolved === 'rgba(0, 0, 0, 0)' || resolved.includes('var(')) return null;
    return cssColorToHex(resolved);
  } finally {
    probe.remove();
  }
}
