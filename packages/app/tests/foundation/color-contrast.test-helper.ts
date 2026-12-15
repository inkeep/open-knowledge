import axe from 'axe-core';
import type { userEvent } from 'vitest/browser';

export const THEMES = ['light', 'dark'] as const;

export type Theme = (typeof THEMES)[number];

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
}

export async function parkPointerInCorner(user: Pick<typeof userEvent, 'hover'>): Promise<void> {
  const park = document.body.appendChild(document.createElement('div'));
  park.style.cssText = 'position:fixed;right:0;bottom:0;width:8px;height:8px';
  try {
    await user.hover(park);
  } finally {
    park.remove();
  }
}

export interface ContrastFailure {
  readonly html: string;
  readonly ratio: number | null;
}

export interface ContrastReport {
  readonly checked: readonly string[];
  readonly failing: readonly ContrastFailure[];
  readonly undetermined: readonly string[];
}

function ratioOf(node: axe.NodeResult): number | null {
  const data = node.any[0]?.data as { contrastRatio?: unknown } | undefined;
  return typeof data?.contrastRatio === 'number' ? data.contrastRatio : null;
}

export async function colorContrastOf(root: Element): Promise<ContrastReport> {
  const results = await axe.run(root, {
    runOnly: { type: 'rule', values: ['color-contrast'] },
  });
  const nodes = (rules: axe.Result[]) => rules.flatMap((rule) => rule.nodes);
  const failing = nodes(results.violations).map((node) => ({
    html: node.html,
    ratio: ratioOf(node),
  }));
  const undetermined = nodes(results.incomplete).map((node) => node.html);
  return {
    checked: [...nodes(results.passes).map((node) => node.html), ...failing.map((f) => f.html)],
    failing,
    undetermined,
  };
}
