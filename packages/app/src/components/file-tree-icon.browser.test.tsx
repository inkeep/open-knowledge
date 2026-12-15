import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { useFileTree } from '@pierre/trees/react';
import { render } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { createFileTreeStyle } from '@/components/file-tree-density';
import { buildOkFileTreeOptions } from '@/components/file-tree-shared';
import { OkFileTree } from '@/components/OkFileTree';

const ROWS_SETTLED_TIMEOUT_MS = 10_000;

const NAMES = ['shot.png', 'shot.png ', 'clip.mp4', 'clip.mp4 ', 'tabbed.png\t', 'wide.png　'];

function SidebarTree({ paths }: { paths: readonly string[] }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const { model } = useFileTree(buildOkFileTreeOptions({ paths: [...paths] }));
  return (
    <div style={{ width: '18rem', height: '24rem' }}>
      <OkFileTree
        model={model}
        hostRef={hostRef}
        ready={ready}
        className="h-full"
        style={createFileTreeStyle('light')}
      />
    </div>
  );
}

function rowIcon(
  host: Element,
  name: string,
): { href: string | null; token: string | null } | null {
  const row = host.shadowRoot?.querySelector(
    `[data-type="item"][data-item-path="${CSS.escape(name)}"]`,
  );
  const icon = row?.querySelector('svg[data-icon-name]');
  if (!icon) return null;
  return {
    href: icon.querySelector('use')?.getAttribute('href') ?? null,
    token: icon.getAttribute('data-icon-token'),
  };
}

describe('file tree icons for names with trailing whitespace', () => {
  test('a stored name ending in whitespace gets the icon of its extension', async () => {
    const { container } = render(<SidebarTree paths={NAMES} />);
    const host = await vi.waitUntil(() => container.querySelector(FILE_TREE_TAG_NAME), {
      timeout: ROWS_SETTLED_TIMEOUT_MS,
    });
    const icons = await vi.waitUntil(
      () => {
        const rendered = NAMES.map((name) => [name, rowIcon(host, name)] as const);
        return rendered.every(([, icon]) => icon !== null) ? rendered : null;
      },
      { timeout: ROWS_SETTLED_TIMEOUT_MS },
    );

    const byName = new Map(icons);
    expect(byName.get('shot.png')?.token).toBe('image');
    expect(byName.get('shot.png ')).toEqual(byName.get('shot.png'));
    expect(byName.get('tabbed.png\t')).toEqual(byName.get('shot.png'));
    expect(byName.get('wide.png　')).toEqual(byName.get('shot.png'));
    expect(byName.get('clip.mp4 ')).toEqual(byName.get('clip.mp4'));
  });
});
