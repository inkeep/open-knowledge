import { render } from '@testing-library/react';
import type { ComponentType, SVGProps } from 'react';
import { describe, expect, test } from 'vitest';
import ClaudeIcon from './claude.svg?react';
import CodexBrandIcon from './codex-brand.svg?react';
import OkIcon from './ok.svg?react';
import OpenClawIcon from './openclaw.svg?react';

function idReferences(root: Element): string[] {
  const found: string[] = [];
  for (const element of [root, ...root.querySelectorAll('*')]) {
    for (const attribute of element.getAttributeNames()) {
      const match = /url\(#([^)]+)\)/.exec(element.getAttribute(attribute) ?? '');
      if (match?.[1]) found.push(match[1]);
    }
  }
  return found;
}

describe.each<[string, ComponentType<SVGProps<SVGSVGElement>>, boolean]>([
  ['ClaudeIcon', ClaudeIcon, false],
  ['OpenClawIcon', OpenClawIcon, true],
  ['CodexBrandIcon', CodexBrandIcon, true],
  ['OkIcon', OkIcon, true],
])('%s on a page with two copies', (_name, Icon, hasReferences) => {
  test('every id is unique and every id reference resolves inside its own svg', () => {
    const { container } = render(
      <>
        <Icon />
        <Icon />
      </>,
    );
    const roots = container.querySelectorAll('svg');
    expect(roots).toHaveLength(2);
    const ids = [...container.querySelectorAll('[id]')].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const root of roots) {
      const references = idReferences(root);
      if (hasReferences) expect(references.length).toBeGreaterThan(0);
      for (const id of references) {
        expect(
          root.querySelector(`[id="${CSS.escape(id)}"]`),
          `${id} resolves inside its svg`,
        ).not.toBeNull();
      }
    }
  });
});

test('ClaudeIcon carries no ids and no id references at all', () => {
  const { container } = render(<ClaudeIcon />);
  expect(container.querySelectorAll('svg')).toHaveLength(1);
  expect(container.querySelectorAll('[id]')).toHaveLength(0);
  expect(idReferences(container)).toHaveLength(0);
});
