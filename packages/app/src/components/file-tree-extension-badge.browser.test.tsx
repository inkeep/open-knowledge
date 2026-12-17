import { FILE_TREE_TAG_NAME, type FileTree as PierreFileTreeModel } from '@pierre/trees';
import { useFileTree } from '@pierre/trees/react';
import { render } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { createFileTreeStyle } from '@/components/file-tree-density';
import {
  applyExtensionBadges,
  OK_EXT_BADGE_ATTR,
  OK_EXT_ROW_ATTR,
  OK_FULLNAME_ROW_ATTR,
} from '@/components/file-tree-extension-badge';
import { buildOkFileTreeOptions } from '@/components/file-tree-shared';
import { OkFileTree } from '@/components/OkFileTree';

const STAMP = '20261021-233419-fa2fcc16';
const TS_CONFLICT_COPY = `a.ts.sync-conflict-${STAMP}`;
const MD_CONFLICT_COPY = `notes.md.sync-conflict-${STAMP}`;
const MERGE_BASE_FORM_COPY = `a.sync-conflict-${STAMP}.ts`;
const TEN_CHARACTER_SUFFIX = 'xcaae56f3.abcdefghij';
const ELEVEN_CHARACTER_SUFFIX = 'xcaae56f3.abcdefghijk';
const SHORT_NAME = 'a.ts';

const ROW_NAMES = [
  SHORT_NAME,
  TS_CONFLICT_COPY,
  MD_CONFLICT_COPY,
  MERGE_BASE_FORM_COPY,
  TEN_CHARACTER_SUFFIX,
  ELEVEN_CHARACTER_SUFFIX,
];

const RIGHT_TO_LEFT_OVERRIDE = '\u202E';
const ESCAPED_RIGHT_TO_LEFT_OVERRIDE = '\\u202e';
const UNSAFE_CONFLICT_COPY = `invoice-x-0${RIGHT_TO_LEFT_OVERRIDE}fdp.zip.sync-conflict-${STAMP}`;
const UNSAFE_SHORT_EXTENSION = `photo.${RIGHT_TO_LEFT_OVERRIDE}gnp`;
const UNSAFE_ESCAPED_LONG_SUFFIX = `xcaae56f3.abc${RIGHT_TO_LEFT_OVERRIDE}defg`;
const UNSAFE_FOLDER = `x${RIGHT_TO_LEFT_OVERRIDE}dir/`;

const UNSAFE_ROW_NAMES = [
  UNSAFE_CONFLICT_COPY,
  UNSAFE_SHORT_EXTENSION,
  UNSAFE_ESCAPED_LONG_SUFFIX,
  UNSAFE_FOLDER,
  MERGE_BASE_FORM_COPY,
];

interface SidebarRowsFixture {
  readonly paths: readonly string[];
  readonly rowNames: readonly string[];
}

const NAME_ROWS: SidebarRowsFixture = {
  paths: ROW_NAMES.map((name) => `src/${name}`),
  rowNames: ROW_NAMES,
};

const UNSAFE_NAME_ROWS: SidebarRowsFixture = {
  paths: UNSAFE_ROW_NAMES.map((name) =>
    name.endsWith('/') ? `src/${name}child.md` : `src/${name}`,
  ),
  rowNames: UNSAFE_ROW_NAMES,
};

const SIDEBAR_WIDTHS = [
  { label: 'minimum', width: '14.625rem' },
  { label: 'default', width: '18rem' },
  { label: 'maximum', width: '32rem' },
] as const;

const DEFAULT_SIDEBAR_WIDTH = SIDEBAR_WIDTHS[1].width;
const ROW_FONT = '0.875rem "Inter Variable"';
const ROWS_SETTLED_TIMEOUT_MS = 10_000;

interface RowRendering {
  readonly name: string;
  readonly badge: string;
  readonly reading: string;
}

function SidebarTree({ width, paths }: { width: string; paths: readonly string[] }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const { model } = useFileTree(
    buildOkFileTreeOptions({
      paths: [...paths],
      initialExpansion: 'open',
    }),
  );
  return (
    <div style={{ width, height: '24rem' }}>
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

function ExpandableTree({
  paths,
  onModel,
}: {
  paths: readonly string[];
  onModel: (model: PierreFileTreeModel) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const { model } = useFileTree(buildOkFileTreeOptions({ paths: [...paths] }));
  useEffect(() => onModel(model), [model, onModel]);
  return (
    <div style={{ width: DEFAULT_SIDEBAR_WIDTH, height: '24rem' }}>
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

function flatParent(node: Node): Element | null {
  if (node.parentElement) return node.parentElement;
  const root = node.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

function clipBoxes(element: Element, boundary: Element): DOMRect[] {
  const boxes: DOMRect[] = [];
  let current: Element | null = element;
  while (current) {
    if (getComputedStyle(current).overflowX !== 'visible') {
      boxes.push(current.getBoundingClientRect());
    }
    if (current === boundary) break;
    current = flatParent(current);
  }
  return boxes;
}

function shownMarkers(row: Element): DOMRect[] {
  return [...row.querySelectorAll('[data-truncate-marker]')]
    .filter((marker) => Number(getComputedStyle(marker).opacity) > 0)
    .map((marker) => marker.getBoundingClientRect());
}

function contains(box: DOMRect, x: number, y: number): boolean {
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

function isUnderAriaHidden(node: Node, scope: Element): boolean {
  let current = node.parentElement;
  while (current && current !== scope) {
    if (current.getAttribute('aria-hidden') === 'true') return true;
    current = current.parentElement;
  }
  return false;
}

function visibleText(scope: Element, row: Element, boundary: Element): string {
  const occluders = shownMarkers(row);
  const walker = scope.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (isUnderAriaHidden(node, scope)) continue;
    const parent = node.parentElement;
    if (!parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const clips = clipBoxes(parent, boundary);
    const content = node.textContent ?? '';
    for (let index = 0; index < content.length; index += 1) {
      const range = scope.ownerDocument.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const box = [...range.getClientRects()].find((rect) => rect.width > 0);
      const x = box ? box.left + box.width / 2 : Number.NaN;
      const y = box ? box.top + box.height / 2 : Number.NaN;
      const visible =
        box !== undefined &&
        clips.every((clip) => contains(clip, x, y)) &&
        !occluders.some((marker) => contains(marker, x, y));
      if (visible) {
        text += content[index];
      } else if (!text.endsWith('…')) {
        text += '…';
      }
    }
  }
  return text;
}

function rowElement(host: Element, name: string): Element | null {
  return (
    host.shadowRoot?.querySelector(
      `[data-type="item"][data-item-path="${CSS.escape(`src/${name}`)}"]`,
    ) ?? null
  );
}

function readRow(host: Element, name: string): RowRendering | null {
  const row = rowElement(host, name);
  const content = row?.querySelector('[data-item-section="content"]');
  if (!row || !content) return null;
  const badgeElement = row.querySelector(`[${OK_EXT_BADGE_ATTR}]`);
  const badge = badgeElement ? visibleText(badgeElement, row, host) : '';
  const nameText = visibleText(content, row, host);
  return {
    name,
    badge,
    reading: badge ? `${nameText}.${badge.toLowerCase()}` : nameText,
  };
}

function markersSettled(host: Element): boolean {
  return [...(host.shadowRoot?.querySelectorAll('[data-truncate-marker]') ?? [])].every(
    (marker) => {
      const opacity = Number(getComputedStyle(marker).opacity);
      return opacity === 0 || opacity === 1;
    },
  );
}

function renderedRowText(host: Element, name: string): string {
  const row = rowElement(host, name);
  const scopes = row
    ? [...row.querySelectorAll(`[data-item-section="content"], [${OK_EXT_BADGE_ATTR}]`)]
    : [];
  let text = '';
  for (const scope of scopes) {
    const walker = scope.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.checkVisibility()) text += node.textContent ?? '';
    }
  }
  return text;
}

async function renderSidebarRows(width: string): Promise<Map<string, RowRendering>> {
  return (await renderSidebar(width, NAME_ROWS)).rows;
}

async function renderSidebar(
  width: string,
  { paths, rowNames }: SidebarRowsFixture,
): Promise<{ host: Element; rows: Map<string, RowRendering> }> {
  const { container } = render(<SidebarTree width={width} paths={paths} />);
  const faces = await document.fonts.load(ROW_FONT, rowNames.join(''));
  if (faces.length === 0 || faces.some((face) => face.status !== 'loaded')) {
    throw new Error('The app font did not load, so row widths would not match the app');
  }
  let previousSnapshot = '';
  return await vi.waitFor(
    () => {
      const host = container.querySelector(FILE_TREE_TAG_NAME);
      if (!host) throw new Error('The tree has not mounted');
      if (!markersSettled(host)) throw new Error('Truncation markers are still fading');
      const rows = new Map<string, RowRendering>();
      for (const name of rowNames) {
        const row = readRow(host, name);
        if (!row) throw new Error(`Row ${name} has not rendered`);
        rows.set(name, row);
      }
      if (!rows.get(MERGE_BASE_FORM_COPY)?.badge) {
        throw new Error('Extension badges have not been applied');
      }
      const snapshot = JSON.stringify([...rows.values()]);
      if (snapshot !== previousSnapshot) {
        previousSnapshot = snapshot;
        throw new Error('Rows are still changing');
      }
      return { host, rows };
    },
    { timeout: ROWS_SETTLED_TIMEOUT_MS },
  );
}

function isNameOrMiddleElision(reading: string, name: string): boolean {
  if (reading === name) return true;
  const parts = reading.split('…');
  if (parts.length !== 2) return false;
  const [prefix, suffix] = parts;
  return (
    name.startsWith(prefix) && name.endsWith(suffix) && prefix.length + suffix.length < name.length
  );
}

function shownName(name: string): string {
  return name.replace(/\/$/, '').replaceAll(RIGHT_TO_LEFT_OVERRIDE, ESCAPED_RIGHT_TO_LEFT_OVERRIDE);
}

async function renderUnsafeRow(width: string, name: string) {
  const { host, rows } = await renderSidebar(width, UNSAFE_NAME_ROWS);
  const row = rows.get(name);
  return {
    row,
    rawOverrideRendered: renderedRowText(host, name).includes(RIGHT_TO_LEFT_OVERRIDE),
  };
}

describe('file tree rows read as their file names', () => {
  describe.each(SIDEBAR_WIDTHS)('at the $label sidebar width ($width)', ({ width }) => {
    test.each([TS_CONFLICT_COPY, MD_CONFLICT_COPY])(
      '%s reads as its name or a middle elision of it',
      async (name) => {
        const row = (await renderSidebarRows(width)).get(name);
        expect(isNameOrMiddleElision(row?.reading ?? '', name), JSON.stringify(row)).toBe(true);
      },
    );

    test('a short name reads in full with no badge', async () => {
      const row = (await renderSidebarRows(width)).get(SHORT_NAME);
      expect(row).toEqual({ name: SHORT_NAME, badge: '', reading: SHORT_NAME });
    });

    test('a merge-base form copy keeps its TS badge and reads as its name', async () => {
      const row = (await renderSidebarRows(width)).get(MERGE_BASE_FORM_COPY);
      expect(row?.badge).toBe('TS');
      expect(
        isNameOrMiddleElision(row?.reading ?? '', MERGE_BASE_FORM_COPY),
        JSON.stringify(row),
      ).toBe(true);
    });

    test('a ten-character extension keeps its badge and reads as its name', async () => {
      const row = (await renderSidebarRows(width)).get(TEN_CHARACTER_SUFFIX);
      expect(row?.badge).toBe('ABCDEFGHIJ');
      expect(
        isNameOrMiddleElision(row?.reading ?? '', TEN_CHARACTER_SUFFIX),
        JSON.stringify(row),
      ).toBe(true);
    });
  });

  describe.each(SIDEBAR_WIDTHS.filter(({ label }) => label !== 'minimum'))(
    'at the $label sidebar width ($width), where an eleven-character suffix name fits',
    ({ width }) => {
      test(`${ELEVEN_CHARACTER_SUFFIX} reads in full`, async () => {
        const row = (await renderSidebarRows(width)).get(ELEVEN_CHARACTER_SUFFIX);
        expect(row?.reading, JSON.stringify(row)).toBe(ELEVEN_CHARACTER_SUFFIX);
      });
    },
  );

  describe('at the default sidebar width', () => {
    test.each([
      [TS_CONFLICT_COPY, 'a.ts'],
      [MD_CONFLICT_COPY, 'notes.md'],
    ])('%s shows its original name %s', async (copy, original) => {
      const row = (await renderSidebarRows(DEFAULT_SIDEBAR_WIDTH)).get(copy);
      expect(row?.reading, JSON.stringify(row)).toContain(original);
    });

    test('conflict copies of different files read differently', async () => {
      const rows = await renderSidebarRows(DEFAULT_SIDEBAR_WIDTH);
      expect(rows.get(TS_CONFLICT_COPY)?.reading).not.toBe(rows.get(MD_CONFLICT_COPY)?.reading);
    });
  });

  describe.each(SIDEBAR_WIDTHS.filter(({ label }) => label !== 'maximum'))(
    'with a right-to-left override in a name, at the $label sidebar width ($width)',
    ({ width }) => {
      test('a conflict copy reads as its escaped name or an elision of it', async () => {
        const { row, rawOverrideRendered } = await renderUnsafeRow(width, UNSAFE_CONFLICT_COPY);
        const reading = row?.reading ?? '';
        const observed = {
          reading,
          rawOverrideRendered,
          showsEscape: reading.includes(ESCAPED_RIGHT_TO_LEFT_OVERRIDE),
          readsAsEscapedName: isNameOrMiddleElision(reading, shownName(UNSAFE_CONFLICT_COPY)),
        };
        expect(observed, JSON.stringify(observed)).toMatchObject({
          rawOverrideRendered: false,
          showsEscape: true,
          readsAsEscapedName: true,
        });
      });
    },
  );

  describe.each(SIDEBAR_WIDTHS.filter(({ label }) => label !== 'minimum'))(
    'with a right-to-left override in a name, at the $label sidebar width ($width), where the escaped name fits',
    ({ width }) => {
      test('a short raw suffix that is long once escaped reads in full', async () => {
        const { row, rawOverrideRendered } = await renderUnsafeRow(
          width,
          UNSAFE_ESCAPED_LONG_SUFFIX,
        );
        const observed = { reading: row?.reading, rawOverrideRendered };
        expect(observed, JSON.stringify({ ...row, rawOverrideRendered })).toEqual({
          reading: shownName(UNSAFE_ESCAPED_LONG_SUFFIX),
          rawOverrideRendered: false,
        });
      });
    },
  );

  describe('with a right-to-left override in a name, at the default sidebar width', () => {
    test('a folder shows its name escaped', async () => {
      const { row, rawOverrideRendered } = await renderUnsafeRow(
        DEFAULT_SIDEBAR_WIDTH,
        UNSAFE_FOLDER,
      );
      const observed = { reading: row?.reading, rawOverrideRendered };
      expect(observed, JSON.stringify({ ...row, rawOverrideRendered })).toEqual({
        reading: 'x\\u202edir',
        rawOverrideRendered: false,
      });
    });

    test('a short extension shows its escaped suffix in its badge', async () => {
      const { row, rawOverrideRendered } = await renderUnsafeRow(
        DEFAULT_SIDEBAR_WIDTH,
        UNSAFE_SHORT_EXTENSION,
      );
      const observed = { badge: row?.badge, reading: row?.reading, rawOverrideRendered };
      expect(observed, JSON.stringify({ ...row, rawOverrideRendered })).toEqual({
        badge: '\\U202EGNP',
        reading: 'photo.\\u202egnp',
        rawOverrideRendered: false,
      });
    });
  });
});

type FolderStep = readonly ['expand' | 'collapse', string];

function ownBadges(path: string): readonly string[] {
  const leaf = path.replace(/\/$/, '').split('/').pop() ?? '';
  const dot = leaf.lastIndexOf('.');
  const own = dot > 0 && !path.endsWith('/') && !leaf.endsWith('.md') ? leaf.slice(dot + 1) : '';
  return own ? ['', own.toUpperCase()] : [''];
}

interface BadgedRow {
  readonly path: string;
  readonly badge: string;
}

function badgedRows(host: Element): BadgedRow[] {
  return [
    ...(host.shadowRoot?.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]') ?? []),
  ].map((row) => ({
    path: row.dataset.itemPath ?? '',
    badge: row.querySelector(`[${OK_EXT_BADGE_ATTR}]`)?.textContent ?? '',
  }));
}

async function settledRows(host: Element, expectedPaths: readonly string[]): Promise<BadgedRow[]> {
  let previous = '';
  return await vi.waitFor(
    () => {
      const rows = badgedRows(host);
      const shown = rows.map((row) => row.path).sort();
      if (JSON.stringify(shown) !== JSON.stringify([...expectedPaths].sort()))
        throw new Error(`Rows shown: ${JSON.stringify(shown)}`);
      if (!rows.some((row) => row.badge !== '')) throw new Error('Badges have not been applied');
      const snapshot = JSON.stringify(rows);
      if (snapshot !== previous) {
        previous = snapshot;
        throw new Error('Rows are still changing');
      }
      return rows;
    },
    { timeout: ROWS_SETTLED_TIMEOUT_MS },
  );
}

function visiblePathsAfter(paths: readonly string[], expanded: ReadonlySet<string>): string[] {
  const visible = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const isFile = depth === parts.length;
      const id = `${parts.slice(0, depth).join('/')}${isFile ? '' : '/'}`;
      visible.add(id);
      if (!isFile && !expanded.has(id)) break;
    }
  }
  return [...visible];
}

describe('a row recycled after folders expand shows only its own badge', () => {
  test.each([
    {
      label: 'expanding two folders',
      paths: ['scripts/run.sh', 'src/a.ts', 'archive.zip', 'index.html', 'package.json'],
      steps: [
        ['expand', 'scripts/'],
        ['expand', 'src/'],
      ] satisfies FolderStep[],
    },
    {
      label: 'expanding, collapsing and re-expanding a folder',
      paths: [
        'big.html',
        'evil.html',
        'logo.svg',
        'Makefile',
        'notes.txt',
        'src/a.ts',
        'src/config.json',
      ],
      steps: [
        ['expand', 'src/'],
        ['collapse', 'src/'],
        ['expand', 'src/'],
      ] satisfies FolderStep[],
    },
  ])('$label', async ({ paths, steps }) => {
    let model: PierreFileTreeModel | null = null;
    const { container } = render(
      <ExpandableTree
        paths={paths}
        onModel={(next) => {
          model = next;
        }}
      />,
    );
    const host = await vi.waitFor(() => {
      const found = container.querySelector(FILE_TREE_TAG_NAME);
      if (!found || !model) throw new Error('The tree has not mounted');
      return found;
    });
    const expanded = new Set<string>();
    const seen: { step: string; foreign: BadgedRow[]; shortName: string | undefined }[] = [];
    const record = async (step: string) => {
      const rows = await settledRows(host, visiblePathsAfter(paths, expanded));
      seen.push({
        step,
        foreign: rows.filter((row) => !ownBadges(row.path).includes(row.badge)),
        shortName: rows.find((row) => row.path === 'src/a.ts')?.badge,
      });
    };
    await record('initial');
    for (const [action, folder] of steps) {
      const item = (model as PierreFileTreeModel | null)?.getItem(folder);
      if (!item || !('expand' in item)) throw new Error(`${folder} is not a folder row`);
      if (action === 'expand') {
        item.expand();
        expanded.add(folder);
      } else {
        item.collapse();
        expanded.delete(folder);
      }
      await record(`${action} ${folder}`);
    }

    expect(seen).toEqual(
      seen.map(({ step, shortName }) => ({
        step,
        foreign: [],
        shortName: shortName === undefined ? undefined : '',
      })),
    );
  });
});

interface PierreRowInit {
  path: string;
  filename: string;
  includeDecoration?: boolean;
  includeAction?: boolean;
  centerSplit?: [string, string];
}

function buildPierreRow(init: PierreRowInit): HTMLElement {
  const row = document.createElement('div');
  row.setAttribute('data-type', 'item');
  row.setAttribute('data-item-path', init.path);

  const contentSection = document.createElement('div');
  contentSection.setAttribute('data-item-section', 'content');
  row.appendChild(contentSection);

  const truncateGroup = document.createElement('div');
  truncateGroup.setAttribute('data-truncate-group-container', 'middle');
  contentSection.appendChild(truncateGroup);

  let basenameText: string;
  let extensionText: string;
  if (init.centerSplit) {
    [basenameText, extensionText] = init.centerSplit;
  } else {
    const lastDot = init.filename.lastIndexOf('.');
    const splitIndex = lastDot >= 0 ? lastDot + 1 : init.filename.length;
    basenameText = init.filename.slice(0, splitIndex);
    extensionText = init.filename.slice(splitIndex);
  }

  truncateGroup.appendChild(buildTruncateSegment('1', basenameText, 'truncate'));
  truncateGroup.appendChild(buildTruncateSegment('1', extensionText, 'fruncate'));

  if (init.includeDecoration) {
    const decoration = document.createElement('div');
    decoration.setAttribute('data-item-section', 'decoration');
    decoration.appendChild(document.createElement('svg'));
    row.appendChild(decoration);
  }

  if (init.includeAction) {
    const action = document.createElement('div');
    action.setAttribute('data-item-section', 'action');
    row.appendChild(action);
  }

  return row;
}

function buildTruncateSegment(
  priority: '1' | '2',
  text: string,
  mode: 'truncate' | 'fruncate',
): HTMLElement {
  const segment = document.createElement('div');
  segment.setAttribute('data-truncate-segment-priority', priority);
  for (const variant of ['visible', 'overflow'] as const) {
    const contentDiv = document.createElement('div');
    contentDiv.setAttribute('data-truncate-content', variant);
    if (mode === 'truncate') {
      contentDiv.appendChild(document.createTextNode(text));
    } else {
      const span = document.createElement('span');
      span.textContent = text;
      contentDiv.appendChild(span);
    }
    segment.appendChild(contentDiv);
  }
  return segment;
}

function basenameTextOf(row: HTMLElement): string {
  const visible = row.querySelector<HTMLElement>(
    '[data-truncate-segment-priority]:first-of-type [data-truncate-content="visible"]',
  );
  return visible?.textContent ?? '';
}

function extensionTextOf(row: HTMLElement): string {
  const visible = row.querySelector<HTMLElement>(
    '[data-truncate-segment-priority]:last-of-type [data-truncate-content="visible"]',
  );
  return visible?.textContent ?? '';
}

function badgeOf(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>(`[${OK_EXT_BADGE_ATTR}]`);
}

describe('applyExtensionBadges — extension badge injection', () => {
  test('.md file: strips trailing dot from basename, injects NO badge', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({ path: 'AGENTS.md', filename: 'AGENTS.md', includeAction: true }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(true);
    expect(basenameTextOf(row)).toBe('AGENTS');
    expect(badgeOf(row)).toBeNull();
  });

  test('.mdx file: strips trailing dot, injects "MDX" badge (uppercase, no leading dot)', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({ path: 'notes/ideas.mdx', filename: 'ideas.mdx', includeAction: true }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(true);
    expect(basenameTextOf(row)).toBe('ideas');
    const badge = badgeOf(row);
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('MDX');
    expect(badge?.textContent).not.toMatch(/^\./);
  });

  test('multi-dot basename: strips only the trailing dot, preserves interior dots', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({
        path: 'reports/report.2026.md',
        filename: 'report.2026.md',
        includeAction: true,
      }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(basenameTextOf(row)).toBe('report.2026');
    expect(badgeOf(row)).toBeNull();
  });

  test('.jpg file: injects "JPG" badge', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({ path: 'images/cat.jpg', filename: 'cat.jpg', includeAction: true }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(badgeOf(row)?.textContent).toBe('JPG');
    expect(basenameTextOf(row)).toBe('cat');
  });

  test('.pdf file: injects a decorative "PDF" badge', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({ path: 'sample.pdf', filename: 'sample.pdf', includeAction: true }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    const badge = badgeOf(row);
    expect(badge?.textContent).toBe('PDF');
    expect(badge?.getAttribute('aria-hidden')).toBe('true');
  });

  test('badge is inserted RIGHT BEFORE the action lane (decoration sits left of badge)', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({
        path: 'symlink.mdx',
        filename: 'symlink.mdx',
        includeDecoration: true,
        includeAction: true,
      }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    const decoration = row.querySelector<HTMLElement>('[data-item-section="decoration"]');
    const action = row.querySelector<HTMLElement>('[data-item-section="action"]');
    const badge = badgeOf(row);

    expect(decoration).not.toBeNull();
    expect(action).not.toBeNull();
    expect(badge).not.toBeNull();

    const order = Array.from(row.children);
    expect(order.indexOf(decoration as Element)).toBeLessThan(order.indexOf(badge as Element));
    expect(order.indexOf(badge as Element)).toBeLessThan(order.indexOf(action as Element));
  });

  test('folder row (path ends with `/`): no badge, basename untouched', () => {
    const root = document.createElement('div');
    root.appendChild(buildPierreRow({ path: 'notes/', filename: 'notes', includeAction: true }));

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(false);
    expect(badgeOf(row)).toBeNull();
    expect(basenameTextOf(row)).toBe('notes');
  });

  test('extension-less file (e.g. LICENSE): no badge, no mutation', () => {
    const root = document.createElement('div');
    root.appendChild(buildPierreRow({ path: 'LICENSE', filename: 'LICENSE', includeAction: true }));

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(false);
    expect(badgeOf(row)).toBeNull();
    expect(basenameTextOf(row)).toBe('LICENSE');
  });

  test('dotfiles remain readable when the sidebar shows all files', () => {
    for (const filename of ['.gitignore', '.DS_Store', '.prettierrc']) {
      const root = document.createElement('div');
      root.appendChild(buildPierreRow({ path: filename, filename, includeAction: true }));

      applyExtensionBadges(root);

      const row = root.firstElementChild as HTMLElement;
      expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(false);
      expect(badgeOf(row)).toBeNull();
      expect(basenameTextOf(row)).toBe('.');
      expect(`${basenameTextOf(row)}${extensionTextOf(row)}`).toBe(filename);
    }
  });

  test('idempotent: repeat call produces no further mutation', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({ path: 'notes/ideas.mdx', filename: 'ideas.mdx', includeAction: true }),
    );

    applyExtensionBadges(root);
    const firstBadge = badgeOf(root.firstElementChild as HTMLElement);
    const firstBasenameText = basenameTextOf(root.firstElementChild as HTMLElement);

    applyExtensionBadges(root);
    const secondBadge = badgeOf(root.firstElementChild as HTMLElement);
    const secondBasenameText = basenameTextOf(root.firstElementChild as HTMLElement);

    expect(secondBadge).toBe(firstBadge);
    expect(secondBasenameText).toBe(firstBasenameText);
  });

  test('badge state self-heals when file is renamed from .mdx to .md', () => {
    const root = document.createElement('div');
    const row = buildPierreRow({
      path: 'notes/ideas.mdx',
      filename: 'ideas.mdx',
      includeAction: true,
    });
    root.appendChild(row);

    applyExtensionBadges(root);
    expect(badgeOf(row)?.textContent).toBe('MDX');

    row.setAttribute('data-item-path', 'notes/ideas.md');

    applyExtensionBadges(root);
    expect(badgeOf(row)).toBeNull();
  });

  test('badge respects DOM mutation contract: when no action lane, appended to row', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({
        path: 'images/cat.png',
        filename: 'cat.png',
        includeAction: false,
      }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    const badge = badgeOf(row);
    expect(badge).not.toBeNull();
    expect(row.lastElementChild).toBe(badge);
  });

  test('folder row: recomposes Pierre center-split into a single end-truncating full name', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({
        path: 'projects/open-knowledge/',
        filename: 'open-knowledge',
        centerSplit: ['open-kn', 'owledge'],
        includeAction: true,
      }),
    );

    applyExtensionBadges(root);

    const row = root.firstElementChild as HTMLElement;
    expect(row.hasAttribute(OK_FULLNAME_ROW_ATTR)).toBe(true);
    expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(false);
    expect(badgeOf(row)).toBeNull();
    expect(basenameTextOf(row)).toBe('open-knowledge');
  });

  test('folder recompose preserves the full name on a second pass', () => {
    const root = document.createElement('div');
    root.appendChild(
      buildPierreRow({
        path: 'projects/open-knowledge/',
        filename: 'open-knowledge',
        centerSplit: ['open-kn', 'owledge'],
        includeAction: true,
      }),
    );

    applyExtensionBadges(root);
    const first = basenameTextOf(root.firstElementChild as HTMLElement);
    applyExtensionBadges(root);
    const second = basenameTextOf(root.firstElementChild as HTMLElement);

    expect(first).toBe('open-knowledge');
    expect(second).toBe('open-knowledge');
  });

  test('flattened breadcrumb row (no middle truncate group) is left untouched', () => {
    const root = document.createElement('div');
    const row = document.createElement('div');
    row.setAttribute('data-type', 'item');
    row.setAttribute('data-item-path', 'public/openknowledge/docs/');
    const content = document.createElement('div');
    content.setAttribute('data-item-section', 'content');
    const flattened = document.createElement('div');
    flattened.setAttribute('data-item-flattened-subitems', '');
    for (const seg of ['public', 'openknowledge', 'docs']) {
      const sub = document.createElement('span');
      sub.setAttribute('data-item-flattened-subitem', seg);
      sub.textContent = seg;
      flattened.appendChild(sub);
    }
    content.appendChild(flattened);
    row.appendChild(content);
    root.appendChild(row);

    applyExtensionBadges(root);

    expect(row.hasAttribute(OK_FULLNAME_ROW_ATTR)).toBe(false);
    expect(row.hasAttribute(OK_EXT_ROW_ATTR)).toBe(false);
    expect(badgeOf(row)).toBeNull();
  });
});
