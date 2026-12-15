import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  BRIDGE_OBSERVER_FILES,
  COLLABORATION_CORE_MODULES,
  EDITOR_CACHE_IMPLEMENTATIONS,
  EDITOR_LIFECYCLE_FILES,
  HANDOFF_DISPATCH_HOMES,
  LOCAL_MENU_ACTION_BUS,
  PAGE_FUNCTION_MODULES,
  PLAYWRIGHT_SPECS,
  SOURCE_POLISH_DIR,
} from '../oxlint.config.ts';
import { gitCleanEnv } from '../scripts/git-clean-env.mjs';
import { PLAYWRIGHT_SPEC_GLOB } from './oxlint-config-bans.reads.mjs';
import { lintAtProductionPaths, scopedFilesMissing } from './production-path-lint.test-helper.mjs';

function firesOf(run, codes) {
  return run.fires
    .filter((fire) => codes.includes(fire.code))
    .map((fire) => `${fire.file} ${fire.line}:${fire.column} ${fire.code}`);
}

function expectLinted(run) {
  expect(typeof run.status).toBe('number');
  expect(run.status).not.toBe(0);
  expect(run.linted).toBe(run.planted);
}

describe('the collaboration core imports neither the host file system nor node:path', () => {
  const IMPORT = 'eslint(no-restricted-imports)';
  const REQUIRE = 'eslint-js(no-restricted-modules)';
  const run = lintAtProductionPaths({
    'packages/server/src/agent-presence.ts': [
      "import { readFileSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      'export const used = [readFileSync, fileURLToPath];',
      '',
    ].join('\n'),
    'packages/server/src/agent-sessions.ts': [
      "import { join } from 'node:path';",
      "import { posix } from 'node:path/posix';",
      'export const used = [join, posix];',
      '',
    ].join('\n'),
    'packages/server/src/bridge-intake.ts': "export { readFile } from 'node:fs/promises';\n",
    'packages/server/src/bridge-watchdog.ts': [
      "import type { Stats } from 'node:fs';",
      'export type Used = Stats;',
      '',
    ].join('\n'),
    'packages/server/src/cc1-broadcast.ts': [
      "export const lazy = await import('node:path/promises');",
      "export const required = require('node:fs');",
      "export const unrelated = require('node:url');",
      '',
    ].join('\n'),
    'packages/server/src/server-observers.ts': [
      "import 'node:path';",
      "import { readFile } from 'fs';",
      'export const used = readFile;',
      '',
    ].join('\n'),
    'packages/server/src/fs-traced.ts': [
      "import { readFileSync } from 'node:fs';",
      'export const used = readFileSync;',
      '',
    ].join('\n'),
  });

  test('refuses node:fs and node:path, with or without the node: prefix, in each of the six modules, and nothing else', () => {
    expectLinted(run);
    expect(firesOf(run, [IMPORT, REQUIRE])).toEqual([
      `packages/server/src/agent-presence.ts 1:1 ${IMPORT}`,
      `packages/server/src/agent-sessions.ts 1:1 ${IMPORT}`,
      `packages/server/src/bridge-intake.ts 1:1 ${IMPORT}`,
      `packages/server/src/bridge-watchdog.ts 1:1 ${IMPORT}`,
      `packages/server/src/cc1-broadcast.ts 1:27 ${IMPORT}`,
      `packages/server/src/cc1-broadcast.ts 2:25 ${REQUIRE}`,
      `packages/server/src/server-observers.ts 1:1 ${IMPORT}`,
      `packages/server/src/server-observers.ts 2:1 ${IMPORT}`,
    ]);
    for (const fire of run.fires.filter((each) => [IMPORT, REQUIRE].includes(each.code))) {
      expect(fire.message).toContain('Keep host file access in the host that calls these modules');
    }
  });

  test('every module the ban names exists in the tree', () => {
    expect(COLLABORATION_CORE_MODULES).toHaveLength(6);
    expect(scopedFilesMissing(COLLABORATION_CORE_MODULES)).toEqual([]);
  });
});

describe('the bridge observers dispatch on settlement, never from a wall-clock timer or a Scheduler', () => {
  const SYNTAX = 'eslint-js(no-restricted-syntax)';
  const run = lintAtProductionPaths({
    'packages/server/src/server-observers.ts': [
      'declare const drain: () => void;',
      'declare const doc: { on(event: string, handler: () => void): void };',
      'declare const scheduler: { setTimeout(cb: () => void, ms: number): number };',
      'declare const sched: { clearTimeout(handle: number): void };',
      'declare const owner: { sched: { clearInterval(handle: number): void } };',
      'declare function makeScheduler(): never;',
      'setTimeout(drain, 5);',
      'globalThis.setTimeout(drain, 5);',
      'scheduler.setTimeout(drain, 5);',
      'setInterval(drain, 5);',
      'sched.clearTimeout(1);',
      'owner.sched.clearInterval(1);',
      'export const injected: Scheduler = makeScheduler();',
      'clearTimeout(1);',
      "export const label = 'setTimeout';",
      'export const setTimeoutMs = 5;',
      'queueMicrotask(drain);',
      "doc.on('afterAllTransactions', drain);",
      '',
    ].join('\n'),
    'packages/app/src/editor/observers.ts': [
      'declare const flush: () => void;',
      'declare const doc: { on(event: string, handler: () => void): void };',
      'setTimeout(flush, 0);',
      "doc.on('afterAllTransactions', flush);",
      '',
    ].join('\n'),
    'packages/server/src/idle-shutdown.ts': [
      'declare const scheduler: { setTimeout(cb: () => void, ms: number): number };',
      'export const timer = scheduler.setTimeout(() => {}, 5);',
      '',
    ].join('\n'),
  });

  test('refuses timers, the sched clears and the Scheduler type in both observer files, and leaves settlement dispatch and other files alone', () => {
    expectLinted(run);
    expect(firesOf(run, [SYNTAX])).toEqual([
      `packages/app/src/editor/observers.ts 3:1 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 3:28 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 7:1 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 8:12 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 9:11 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 10:1 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 11:1 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 12:1 ${SYNTAX}`,
      `packages/server/src/server-observers.ts 13:24 ${SYNTAX}`,
    ]);
    for (const fire of run.fires.filter((each) => each.code === SYNTAX)) {
      expect(fire.message).toContain('Do the deferred work in the settlement handler');
    }
  });

  test('both observer files the ban names exist in the tree', () => {
    expect(BRIDGE_OBSERVER_FILES).toHaveLength(2);
    expect(scopedFilesMissing(BRIDGE_OBSERVER_FILES)).toEqual([]);
  });
});

describe('app source never loads y-prosemirror beside @tiptap/y-tiptap', () => {
  const IMPORT = 'eslint(no-restricted-imports)';
  const REQUIRE = 'eslint-js(no-restricted-modules)';
  const binding =
    "import { ySyncPlugin } from 'y-prosemirror';\nexport const used = ySyncPlugin;\n";
  const run = lintAtProductionPaths({
    'packages/app/src/editor/y-binding.ts': [
      "import { ySyncPlugin } from 'y-prosemirror';",
      "import type { YSyncOpts } from 'y-prosemirror';",
      "import { prosemirrorToYDoc } from 'y-prosemirror/dist/y-prosemirror.cjs';",
      "import 'y-prosemirror';",
      "export { yUndoPlugin } from 'y-prosemirror';",
      "import { ySyncPlugin as tiptapSync } from '@tiptap/y-tiptap';",
      "import helper from 'y-prosemirror-helpers';",
      "export const lazy = import('y-prosemirror');",
      "export const required = require('y-prosemirror');",
      "export const deep = require('y-prosemirror/dist/y-prosemirror.cjs');",
      'export type Options = YSyncOpts;',
      'export const used = [ySyncPlugin, prosemirrorToYDoc, tiptapSync, helper];',
      '',
    ].join('\n'),
    'packages/app/src/lib/brain-paths.ts': binding,
    'packages/app/src/editor/y-binding.test.ts': binding,
    'packages/server/src/y-binding.ts': binding,
  });

  test('refuses every way app source can load y-prosemirror, route-admit consumers and tests included, and leaves @tiptap/y-tiptap and other packages alone', () => {
    expectLinted(run);
    expect(firesOf(run, [IMPORT, REQUIRE])).toEqual([
      `packages/app/src/editor/y-binding.test.ts 1:1 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 1:1 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 2:1 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 3:1 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 4:1 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 5:1 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 8:21 ${IMPORT}`,
      `packages/app/src/editor/y-binding.ts 9:25 ${REQUIRE}`,
      `packages/app/src/editor/y-binding.ts 10:21 ${REQUIRE}`,
      `packages/app/src/lib/brain-paths.ts 1:1 ${IMPORT}`,
    ]);
    for (const fire of run.fires.filter((each) => each.code === IMPORT)) {
      expect(fire.message).toContain('Import the Yjs binding from @tiptap/y-tiptap');
    }
  });
});

describe('app surfaces reach the hand-off primitives only through useHandoffDispatch', () => {
  const IMPORT = 'eslint(no-restricted-imports)';
  const dispatch =
    "import { dispatchHandoff } from '@/lib/handoff/dispatch';\nexport const used = dispatchHandoff;\n";
  const run = lintAtProductionPaths({
    'packages/app/src/components/FileSidebar.tsx': [
      "import { dispatchHandoff } from '@/lib/handoff/dispatch';",
      "export { openExternal } from '@/lib/handoff/open-external';",
      "import { useHandoffDispatch } from '@/components/handoff/useHandoffDispatch';",
      "import { HANDOFF_TARGETS } from '@/lib/handoff/targets';",
      "export const lazy = import('@/lib/handoff/dispatch');",
      'export const used = [dispatchHandoff, useHandoffDispatch, HANDOFF_TARGETS];',
      '',
    ].join('\n'),
    'packages/app/src/components/NewItemDialog.tsx': [
      "import { openExternal } from '@/lib/handoff/open-external';",
      'export const used = openExternal;',
      '',
    ].join('\n'),
    'packages/app/src/components/handoff/OpenInAgentMenuItem.tsx': [
      "import { dispatchHandoff } from '@/lib/handoff/dispatch';",
      "import { ySyncPlugin } from 'y-prosemirror';",
      'export const used = [dispatchHandoff, ySyncPlugin];',
      '',
    ].join('\n'),
    'packages/app/src/lib/handoff/targets.ts': dispatch,
    'packages/app/src/components/FileSidebar.dom.test.tsx': dispatch,
    'packages/app/src/lib/handoff-fixtures.test-helper.ts': dispatch,
  });

  test('refuses a direct import of the dispatch primitives outside their two homes and tests, route-admit consumers included, and keeps the other app bans in those homes', () => {
    expectLinted(run);
    expect(firesOf(run, [IMPORT])).toEqual([
      `packages/app/src/components/FileSidebar.tsx 1:1 ${IMPORT}`,
      `packages/app/src/components/FileSidebar.tsx 2:1 ${IMPORT}`,
      `packages/app/src/components/FileSidebar.tsx 5:21 ${IMPORT}`,
      `packages/app/src/components/handoff/OpenInAgentMenuItem.tsx 2:1 ${IMPORT}`,
      `packages/app/src/components/NewItemDialog.tsx 1:1 ${IMPORT}`,
    ]);
    const handoffFires = run.fires.filter(
      (fire) => fire.code === IMPORT && !fire.file.includes('/handoff/'),
    );
    for (const fire of handoffFires) {
      expect(fire.message).toContain('through useHandoffDispatch().dispatch()');
    }
  });

  test('both homes the exemption names exist in the tree', () => {
    const okRoot = fileURLToPath(new URL('..', import.meta.url));
    expect(HANDOFF_DISPATCH_HOMES).toHaveLength(2);
    expect(
      HANDOFF_DISPATCH_HOMES.filter(
        (home) => !existsSync(join(okRoot, home.replace(/\/\*\*$/, ''))),
      ),
    ).toEqual([]);
  });
});

describe('source polish never hides or skips source text', () => {
  const SYNTAX = 'eslint-js(no-restricted-syntax)';
  const hiding =
    "import { Decoration, EditorView } from '@codemirror/view';\nexport const used = [Decoration.replace({}), EditorView.atomicRanges];\n";
  const run = lintAtProductionPaths({
    [`${SOURCE_POLISH_DIR}/hidden-span.ts`]: [
      "import { Decoration, EditorView } from '@codemirror/view';",
      "import { useEffect } from 'react';",
      'export const hidden = Decoration.replace({});',
      "export const computed = Decoration['replace']({});",
      'export const atomic = EditorView.atomicRanges.of(() => Decoration.none);',
      "export const atomicComputed = EditorView['atomicRanges'];",
      'export const kept = [Decoration.mark({}), Decoration.line({}), Decoration.widget({ side: 1 })];',
      "export const text = 'a-b'.replace('-', ' ');",
      "export const named = 'atomicRanges';",
      'export const used = useEffect;',
      '',
    ].join('\n'),
    [`${SOURCE_POLISH_DIR}/index.ts`]: [
      "import { useEffect } from 'react';",
      'export function useBrowserOnly() {',
      '  useEffect(() => {',
      "    if (typeof window !== 'undefined') return;",
      '  }, []);',
      '}',
      '',
    ].join('\n'),
    [`${SOURCE_POLISH_DIR}/tables/row-widget.ts`]: [
      "import { Decoration } from '@codemirror/view';",
      'export const row = Decoration.replace({ block: true });',
      '',
    ].join('\n'),
    [`${SOURCE_POLISH_DIR}/view-plugin.test.ts`]: hiding,
    [`${SOURCE_POLISH_DIR}/broken-ref.test-helper.ts`]: hiding,
    'packages/app/src/editor/plugins/fold-widget.ts': hiding,
  });

  test('refuses Decoration.replace and atomicRanges anywhere under source-polish outside its tests, keeps the base syntax bans there, and leaves the rest of the editor alone', () => {
    expectLinted(run);
    expect(firesOf(run, [SYNTAX])).toEqual([
      `${SOURCE_POLISH_DIR}/hidden-span.ts 3:23 ${SYNTAX}`,
      `${SOURCE_POLISH_DIR}/hidden-span.ts 4:25 ${SYNTAX}`,
      `${SOURCE_POLISH_DIR}/hidden-span.ts 5:34 ${SYNTAX}`,
      `${SOURCE_POLISH_DIR}/hidden-span.ts 6:42 ${SYNTAX}`,
      `${SOURCE_POLISH_DIR}/hidden-span.ts 9:22 ${SYNTAX}`,
      `${SOURCE_POLISH_DIR}/index.ts 4:16 ${SYNTAX}`,
      `${SOURCE_POLISH_DIR}/tables/row-widget.ts 2:20 ${SYNTAX}`,
    ]);
    const polishFires = run.fires.filter(
      (fire) => fire.code === SYNTAX && !fire.file.endsWith('/index.ts'),
    );
    for (const fire of polishFires) {
      expect(fire.message).toContain('every source character stays visible and cursor-reachable');
    }
  });

  test('the source-polish directory the ban names exists in the tree', () => {
    expect(scopedFilesMissing([SOURCE_POLISH_DIR])).toEqual([]);
  });
});

describe('the editor cache surfaces never reach editor.mount() or editor.unmount()', () => {
  const SYNTAX = 'eslint-js(no-restricted-syntax)';
  const [EDITOR_CACHE, TIPTAP_EDITOR] = EDITOR_LIFECYCLE_FILES;
  const implementations = EDITOR_CACHE_IMPLEMENTATIONS.map(
    (name) => `export function ${name}() {}`,
  ).join('\n');
  const browserOnly = [
    "import { useEffect } from 'react';",
    'export function useBrowserOnly() {',
    '  useEffect(() => {',
    "    if (typeof window !== 'undefined') return;",
    '  }, []);',
    '}',
  ].join('\n');
  const calls = [
    'editor.mount(target)',
    'editor.mount (target)',
    'editor.mount\n(target)',
    'editor.unmount()',
    'editor.unmount ()',
    'editor.unmount\n()',
    'entry.editor.mount(target)',
    'editor?.mount(target)',
    'editor.mount?.(target)',
    'editor?.mount?.(target)',
    'editor?.unmount()',
    'editor.unmount?.()',
    'editor?.unmount?.()',
    '(editor as Editor)!.mount(target)',
  ];
  const adjacent = [
    'editor.destroy(); other.mount(target);',
    'interface Editor { mount(target): void; unmount(): void; }',
    "const example = 'editor.mount(target)';",
    '/* editor.mount(target); editor.unmount(); */',
    'constructed.view.mount(target)',
  ];
  const pairs = [
    ['new editor.mount(target)', 'new other.mount(target)'],
    ['new entry.editor.unmount()', 'new entry.other.unmount()'],
    ['new editor.mount', 'new other.mount'],
    ['const m = editor.mount; m(target)', 'const m = editor.destroy; m(target)'],
    ['editor.mount.call(editor, target)', 'editor.destroy.call(editor, target)'],
    ['editor.mount.apply(editor, [target])', 'editor.destroy.apply(editor, [target])'],
    ['editor.mount.bind(editor)', 'editor.destroy.bind(editor)'],
    ["editor['mount'](target)", "editor['destroy'](target)"],
    ['editor[`unmount`]()', 'editor[`destroy`]()'],
    ['editor[method](target)', 'editor[0]'],
    ["editor[('mount' as string)](target)", "editor[('destroy' as string)](target)"],
    ["editor['mount' satisfies string]", "editor['destroy' satisfies string]"],
    ["editor['mount'!]", "editor['destroy'!]"],
    ['(editor as Editor).mount(target)', '(editor as Editor).destroy(target)'],
    ['(<Editor>editor).mount(target)', '(<Editor>editor).destroy(target)'],
    ['(editor<Editor>).mount(target)', '(editor<Editor>).destroy(target)'],
    ['(editor satisfies Editor).mount(target)', '(editor satisfies Editor).destroy(target)'],
    ['editor!.unmount()', 'editor!.destroy()'],
    ['(editor).mount(target)', '(editor).destroy(target)'],
    ["editor?.['mount']?.(target)", "editor?.['destroy']?.(target)"],
    ['const { unmount } = editor; unmount()', 'const { destroy } = editor; destroy()'],
    ["const { 'mount': m } = editor; m(target)", "const { 'destroy': m } = editor; m(target)"],
    ["const { ['mount']: m } = editor", "const { ['destroy']: m } = editor"],
    ['const { [key]: m } = editor', "const { ['destroy']: m } = editor"],
    ['const { ...rest } = editor', 'const { destroy: rest } = editor'],
    ['({ mount: m } = editor)', '({ destroy: m } = editor)'],
    ["({ ['unmount']: m } = editor)", "({ ['destroy']: m } = editor)"],
    ['({ [key]: m } = editor)', "({ ['destroy']: m } = editor)"],
    ['({ ...rest } = editor)', '({ destroy: rest } = editor)'],
  ];
  const cases = [
    ...calls.map((source) => ({ source, fires: true })),
    ...adjacent.map((source) => ({ source, fires: false })),
    ...pairs.flatMap(([bad, good]) => [
      { source: bad, fires: true },
      { source: good, fires: false },
    ]),
  ];
  const lines = [
    implementations,
    browserOnly,
    "export * from './impl';",
    "export { editor } from './impl';",
  ]
    .join('\n')
    .split('\n');
  const reexportLines = [lines.length - 1, lines.length];
  const firingLines = [];
  cases.forEach(({ source, fires }, index) => {
    lines.push(`export function case${index}() {`);
    if (fires) firingLines.push(lines.length + 1);
    lines.push(...source.split('\n'), '}');
  });
  const baseLine = EDITOR_CACHE_IMPLEMENTATIONS.length + 4;
  const run = lintAtProductionPaths({
    [EDITOR_CACHE]: `${lines.join('\n')}\n`,
    [TIPTAP_EDITOR]: [
      "export * from './impl';",
      'export function park() {',
      '  editor.mount(target);',
      '  this.editor.unmount();',
      '  other.mount(target);',
      '  editor.destroy();',
      '}',
      browserOnly,
      '',
    ].join('\n'),
    'packages/app/src/editor/mount-promise.ts':
      'export function construct() {\n  constructed.editor.mount(transient);\n}\n',
  });

  test('refuses every way the old scan refused of reaching the lifecycle methods in editor-cache.ts, and nothing adjacent', () => {
    expectLinted(run);
    const fired = run.fires
      .filter((fire) => fire.file === EDITOR_CACHE && fire.code === SYNTAX)
      .map((fire) => fire.line);
    expect(fired).toEqual([baseLine, ...reexportLines, ...firingLines]);
    expect(firingLines).toHaveLength(calls.length + pairs.length);
    for (const fire of run.fires.filter(
      (fire) =>
        fire.file === EDITOR_CACHE && fire.code === SYNTAX && firingLines.includes(fire.line),
    )) {
      expect(fire.message).toContain('Reparent editor.editorView.dom instead');
    }
  });

  test('refuses the calls in TiptapEditor.tsx too, keeps the base syntax bans there, and leaves the cache-only rules and other modules alone', () => {
    expect(firesOf(run, [SYNTAX]).filter((fire) => !fire.startsWith(EDITOR_CACHE))).toEqual([
      `${TIPTAP_EDITOR} 3:3 ${SYNTAX}`,
      `${TIPTAP_EDITOR} 4:3 ${SYNTAX}`,
      `${TIPTAP_EDITOR} 11:16 ${SYNTAX}`,
    ]);
  });

  test('requires each of the seven exported implementations to stay in editor-cache.ts', () => {
    const missing = lintAtProductionPaths({
      [EDITOR_CACHE]: `${EDITOR_CACHE_IMPLEMENTATIONS.map((name) => `function ${name}() {}`).join('\n')}\nexport const all = [${EDITOR_CACHE_IMPLEMENTATIONS.join(', ')}];\n`,
    });
    expectLinted(missing);
    const fires = missing.fires.filter((fire) => fire.code === SYNTAX);
    expect(fires.map((fire) => `${fire.line}:${fire.column}`)).toEqual(
      EDITOR_CACHE_IMPLEMENTATIONS.map(() => '1:1'),
    );
    expect(
      fires.map((fire) => fire.message.match(/exported (\w+) implementation/)?.[1]).sort(),
    ).toEqual([...EDITOR_CACHE_IMPLEMENTATIONS].sort());
  });

  test('fails the lint on an editor-cache.ts it cannot parse', () => {
    const broken = lintAtProductionPaths({
      [EDITOR_CACHE]: `${implementations}\nconst broken = ;\n`,
    });
    expect(typeof broken.status).toBe('number');
    expect(broken.status).not.toBe(0);
    expect(broken.fires.some((fire) => fire.file === EDITOR_CACHE)).toBe(true);
  });

  test('both files the ban names exist in the tree', () => {
    expect(scopedFilesMissing(EDITOR_LIFECYCLE_FILES)).toEqual([]);
  });
});

describe('app source listens for native menu actions only through the local bus', () => {
  const SYNTAX = 'eslint-js(no-restricted-syntax)';
  const [APP_BRIDGE_OBSERVER, SERVER_BRIDGE_OBSERVER] = BRIDGE_OBSERVER_FILES;
  const [EDITOR_CACHE, TIPTAP_EDITOR] = EDITOR_LIFECYCLE_FILES;
  const listener = 'export const off = bridge.onMenuAction(handler);\n';
  const run = lintAtProductionPaths({
    'packages/app/src/components/FileSidebar.tsx': [
      "import { useEffect } from 'react';",
      "import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';",
      'export const direct = window.okDesktop?.onMenuAction((action) => action);',
      "export const computed = bridge['onMenuAction'](handler);",
      'export const held = bridge.onMenuAction;',
      "export const viaBus = subscribeLocalMenuAction(['toggle-sidebar'], handler);",
      'export const fake = { onMenuAction: () => () => {} };',
      'export const other = bridge.onMenuActionHandled(handler);',
      'export function useBrowserOnly() {',
      '  useEffect(() => {',
      "    if (typeof window !== 'undefined') return;",
      '  }, []);',
      '}',
      '',
    ].join('\n'),
    [LOCAL_MENU_ACTION_BUS]: [
      "if (typeof bridge.onMenuAction === 'function') bridge.onMenuAction(forward);",
      'export {};',
      '',
    ].join('\n'),
    'packages/app/src/components/FileSidebar.menu-action.dom.test.tsx': listener,
    'packages/app/src/components/NavigatorApp.settings.test-helper.tsx': listener,
    [APP_BRIDGE_OBSERVER]: listener,
    [EDITOR_CACHE]: `${EDITOR_CACHE_IMPLEMENTATIONS.map((name) => `export function ${name}() {}`).join('\n')}\n${listener}`,
    [TIPTAP_EDITOR]: listener,
    [`${SOURCE_POLISH_DIR}/view-plugin.ts`]: listener,
    [SERVER_BRIDGE_OBSERVER]: listener,
    'packages/desktop/src/preload/menu.ts': listener,
  });
  const menuFires = run.fires
    .filter((fire) => fire.code === SYNTAX && fire.message.includes('subscribeLocalMenuAction()'))
    .map((fire) => `${fire.file} ${fire.line}:${fire.column}`);

  test('refuses any onMenuAction access in app source outside the bus and tests, the files with their own syntax bans included', () => {
    expectLinted(run);
    expect(menuFires).toEqual([
      `packages/app/src/components/FileSidebar.tsx 3:23`,
      `packages/app/src/components/FileSidebar.tsx 4:25`,
      `packages/app/src/components/FileSidebar.tsx 5:21`,
      `${EDITOR_CACHE} 8:20`,
      `${APP_BRIDGE_OBSERVER} 1:20`,
      `${SOURCE_POLISH_DIR}/view-plugin.ts 1:20`,
      `${TIPTAP_EDITOR} 1:20`,
    ]);
  });

  test('keeps the base syntax bans in app source and in the bus', () => {
    expect(
      run.fires
        .filter(
          (fire) => fire.code === SYNTAX && !fire.message.includes('subscribeLocalMenuAction()'),
        )
        .map((fire) => `${fire.file} ${fire.line}:${fire.column}`),
    ).toEqual([`packages/app/src/components/FileSidebar.tsx 11:16`]);
  });

  test('the bus file the exemption names exists in the tree', () => {
    expect(scopedFilesMissing([LOCAL_MENU_ACTION_BUS])).toEqual([]);
  });
});

describe('Playwright specs avoid the flake and portability classes the e2e bans name', () => {
  const SYNTAX = 'eslint-js(no-restricted-syntax)';
  const IMPORT = 'eslint(no-restricted-imports)';
  const SPEC = 'packages/app/tests/stress/planted-bans.e2e.ts';
  const A11Y_SPEC = 'packages/app/tests/a11y/planted.e2e.ts';
  const HELPER = 'packages/app/tests/stress/_helpers/remote-images.ts';
  const TREE_TEST = 'packages/app/tests/stress/planted.test.ts';
  const OUTSIDE_SPEC = 'packages/app/tests/integration/planted.e2e.ts';
  const APP_MODULE = 'packages/app/src/lib/image-sample.ts';
  const HELPER_IMPORT = 'Import e2e helpers from the barrel';
  const FIXED_WAIT = 'Wait for the UI state, event or request';
  const NETWORK_IDLE = 'Unrelated requests can hold Playwright network idle';
  const IMAGE = 'A remote placeholder image fails offline';
  const specFires = {
    10: FIXED_WAIT,
    11: FIXED_WAIT,
    12: NETWORK_IDLE,
    14: 'page.pause() opens the Playwright inspector',
    16: 'Specs run on WebKit too',
    18: 'Meta+X does nothing on Linux CI',
    19: 'Meta+X does nothing on Linux CI',
    22: 'Pass null second',
    24: 'Pass null second',
    25: 'Pass null second',
    27: IMAGE,
    30: "Do not use `typeof window !== 'undefined'` inside useEffect",
  };
  const specPaths = execFileSync('git', ['ls-files', '-z', `:(glob)${PLAYWRIGHT_SPEC_GLOB}`], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: gitCleanEnv(),
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const specDirs = [...new Set(specPaths.map((path) => posix.dirname(path)))];
  const waitAndCountCases = [
    'export async function check(page, rows) {',
    '  await page.waitForTimeout(10);',
    "  await page.goto('/', { waitUntil: 'networkidle' });",
    "  await page.waitForLoadState('networkidle');",
    '  expect(await rows.count()).toBe(2);',
    "  await page.goto('/', { waitUntil: 'domcontentloaded' });",
    "  await page.waitForLoadState('domcontentloaded');",
    "  await page.waitForEvent('networkidle');",
    '  await expect(rows).toHaveCount(2);',
    '  await rows.waitFor({ timeout: 10 });',
    '  await page.pause();',
    "  await page['waitForLoadState']('networkidle0');",
    "  await page['waitForLoadState']('load');",
    "  await page.reload({ 'waitUntil': `networkidle0` });",
    "  await page.reload({ 'waitUntil': `load` });",
    '  await page.mainFrame().waitForLoadState(`networkidle`);',
    '  await page.mainFrame().waitForLoadState(`domcontentloaded`);',
    "  await waitForLoadState('networkidle');",
    "  await waitForLoadState('load');",
    `  await page.goto('/', { waitUntil: \`networkidle\${suffix}\` });`,
    "  await page[`waitForLoadState`]('networkidle');",
    "  await page[`waitForLoadState`]('load');",
    "  await page.reload({ [`waitUntil`]: 'networkidle' });",
    "  await page.reload({ [`waitUntil`]: 'domcontentloaded' });",
    '}',
  ].join('\n');
  const typedWaitPairs = [
    ["page.waitForLoadState('networkidle' as const)", "page.waitForLoadState('load' as const)"],
    ["({ waitUntil: 'networkidle' as const })", "({ waitUntil: 'load' as const })"],
    [
      "page.waitForLoadState('networkidle' satisfies 'networkidle' | 'load')",
      "page.waitForLoadState('load' satisfies 'networkidle' | 'load')",
    ],
    [
      "({ waitUntil: 'networkidle' satisfies 'networkidle' | 'load' })",
      "({ waitUntil: 'load' satisfies 'networkidle' | 'load' })",
    ],
    ["page.waitForLoadState('networkidle'!)", "page.waitForLoadState('load'!)"],
    ["page.waitForLoadState!('networkidle')", "page.waitForEvent!('networkidle')"],
    ["page.waitForLoadState(<const>'networkidle')", "page.waitForLoadState(<const>'load')"],
    ["({ ['waitUntil' as const]: 'networkidle' })", "({ ['state' as const]: 'networkidle' })"],
    [
      "page['waitForLoadState' as const]('networkidle')",
      "page['waitForEvent' as const]('networkidle')",
    ],
    [
      "((waitForLoadState!) as Wait)(('networkidle0' as const)!)",
      "((waitForEvent!) as Wait)(('networkidle0' as const)!)",
    ],
    ["(page?.waitForLoadState)?.('networkidle')", "(page?.getByText)?.('networkidle')"],
    ["(page?.waitForLoadState as Wait)('networkidle')", "(page?.getByText as Wait)('networkidle')"],
    [
      "(waitForLoadState<'networkidle'>)('networkidle')",
      "(getText<typeof waitForLoadState>)('networkidle')",
    ],
    [
      'page.waitForLoadState((`network\\x69dle` as const)!)',
      'page.waitForLoadState((`lo\\x61d` as const)!)',
    ],
  ];
  const typedSpec = 'packages/app/src/lib/typed-waits.e2e.ts';
  const browserTest = 'packages/app/src/lib/typed-waits.browser.test.ts';
  const typedWaits = [
    ...typedWaitPairs.flat(),
    "(page?.waitForLoadState.toString)?.('networkidle')",
    "(chooseHandler(page.waitForLoadState as Wait) as Wait)('networkidle')",
    "({ [waitUntil]: 'networkidle' })",
    "page[waitForLoadState]('networkidle')",
    "({ waitUntil: 'networkidle2' })",
    "page.waitForLoadState('networkidle2')",
    "page.waitForLoadState((pick('networkidle' as const))!)",
    "page.waitForLoadState('load', 'networkidle' as const)",
    "({ ['mode' as 'waitUntil']: 'networkidle' })",
    "page['getByText' as 'waitForLoadState']('networkidle')",
    "({ [pick('waitUntil' as const)!]: 'networkidle' })",
    "page[pick('waitForLoadState' as const)!]('networkidle')",
    "capture('networkidle', page.waitForLoadState('load'))",
  ].join(';\n');
  const probes = specDirs.map((dir) => `${dir}/planted-waits.e2e.ts`);
  const adjacentHelper = 'packages/desktop/tests/smoke/planted-waits.ts';
  const run = lintAtProductionPaths({
    ...Object.fromEntries(probes.map((path) => [path, waitAndCountCases])),
    [adjacentHelper]: waitAndCountCases,
    [typedSpec]: typedWaits,
    [browserTest]: typedWaits,
    [SPEC]: [
      "import { expect, test } from '@playwright/test';",
      "import { waitForImageDecoded } from './_helpers';",
      "import { openDoc } from './_helpers/open-doc';",
      "import { nested } from '../stress/_helpers/nested-name';",
      "export { thing } from './_helpers/thing';",
      "import { useEffect } from 'react';",
      "export const lazy = () => import('./_helpers/lazy-one');",
      'export const used = [expect, waitForImageDecoded, openDoc, nested, useEffect];',
      "test('planted', async ({ page, popup, animation, browserName }) => {",
      '  await page.waitForTimeout(100);',
      '  await popup.waitForTimeout(100);',
      "  await page.goto('/', { waitUntil: 'networkidle' });",
      "  await page.goto('/', { waitUntil: 'domcontentloaded' });",
      '  await page.pause();',
      '  await animation.pause();',
      "  test.skip(browserName === 'webkit', 'flaky');",
      "  test.skip(browserName === 'firefox', 'not supported');",
      "  await page.keyboard.press('Meta+A');",
      '  await page.keyboard.press(`Meta+Backspace`);',
      "  await page.keyboard.press('ControlOrMeta+A');",
      "  await page.keyboard.press('Meta+Shift+Z');",
      "  await page.waitForFunction(() => document.title === 'x', { timeout: 5000 });",
      "  await page.waitForFunction(() => document.title === 'x', null, { timeout: 5000 });",
      '  await page.waitForFunction((n) => document.title === n, { polling: 100 });',
      "  await waitForFunction(() => document.title === 'x', { timeout: 1 });",
      '  await page.waitForFunction((arg) => arg.ready, { ready: true });',
      "  await page.route('**://picsum.photos/**', () => {});",
      '  await new Promise((resolve) => setTimeout(resolve, 100));',
      '  useEffect(() => {',
      "    if (typeof window !== 'undefined') return;",
      '  }, []);',
      '});',
      '',
    ].join('\n'),
    [A11Y_SPEC]: [
      "import { test } from '@playwright/test';",
      "test('a11y', async ({ page }) => {",
      '  await page.waitForTimeout(1);',
      '});',
      '',
    ].join('\n'),
    [HELPER]: [
      "import { sibling } from '../_helpers/sibling-file';",
      'export const positives = [',
      '  \'<img src="https://picsum.photos/200" alt="remote" />\',',
      "  '![alt](https://via.placeholder.com/50)',",
      '  \'src="https://IMAGES.UNSPLASH.COM/photo-1" />\',',
      "  ['picsum.photos'],",
      '  `**://picsum.photos/**`,',
      "  'https://picsum.photos/200',",
      '];',
      'export const negatives = [',
      '  \'<img src="https://example.com/safe.png" alt="safe" />\',',
      "  '![remote](https://invalid.invalid/missing.png)',",
      '  \'<img src="/real-shot.png" alt="local" />\',',
      "  'https://unsplash.com/photos/abc',",
      "  'notpicsum.photosly',",
      "  'picsumXphotos',",
      '];',
      'export const settle = (page) => page.waitForTimeout(1);',
      'export const used = sibling;',
      '',
    ].join('\n'),
    [TREE_TEST]: [
      "const loaded = require('node:fs');",
      "export const host = 'https://picsum.photos/1';",
      'export const used = loaded;',
      '',
    ].join('\n'),
    [OUTSIDE_SPEC]: [
      "import { openDoc } from './_helpers/open-doc';",
      "export const settle = (page) => [page.waitForTimeout(1), openDoc, 'https://picsum.photos/1'];",
      '',
    ].join('\n'),
    [APP_MODULE]: "export const sample = 'https://picsum.photos/1';\n",
  });
  const linesOf = (file, code) =>
    run.fires.filter((fire) => fire.file === file && fire.code === code).map((fire) => fire.line);

  test('refuses each banned form in a stress or a11y spec, for its own reason, and leaves the adjacent forms alone', () => {
    expectLinted(run);
    expect(linesOf(SPEC, SYNTAX)).toEqual(Object.keys(specFires).map(Number));
    for (const fire of run.fires.filter((fire) => fire.file === SPEC && fire.code === SYNTAX)) {
      expect(fire.message).toContain(specFires[fire.line]);
    }
    expect(linesOf(A11Y_SPEC, SYNTAX)).toEqual([3]);
  });

  test('refuses an import from a file inside _helpers in a spec, static, re-exported or dynamic, and not the barrel', () => {
    expect(linesOf(SPEC, IMPORT)).toEqual([3, 4, 5, 7]);
    for (const fire of run.fires.filter((fire) => fire.code === IMPORT)) {
      expect(fire.message).toContain(HELPER_IMPORT);
    }
  });

  test('refuses a remote placeholder host in any module under the roots, helpers and tests included, and keeps the test bans there', () => {
    expect(linesOf(HELPER, SYNTAX)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(linesOf(HELPER, IMPORT)).toEqual([]);
    expect(linesOf(TREE_TEST, SYNTAX)).toEqual([1, 2]);
    for (const fire of run.fires.filter(
      (fire) => (fire.file === HELPER || fire.file === TREE_TEST) && fire.line > 1,
    )) {
      expect(fire.message).toContain(IMAGE);
    }
  });

  test('bans fixed waits and network idle in every package spec directory and leaves helpers alone', () => {
    expectLinted(run);
    expect(probes.length).toBeGreaterThan(0);
    for (const path of probes) {
      const syntax = run.fires.filter((fire) => fire.file === path && fire.code === SYNTAX);
      const appSpec =
        path.startsWith('packages/app/tests/stress/') ||
        path.startsWith('packages/app/tests/a11y/');
      const networkIdleLines = [3, 4, 12, 14, 16, 18, 21, 23];
      const expected = [2, ...networkIdleLines];
      if (appSpec) expected.push(11);
      expect(
        syntax.map((fire) => fire.line),
        path,
      ).toEqual(expected.sort((a, b) => a - b));
      expect(syntax[0].message).toContain(FIXED_WAIT);
      for (const fire of syntax.filter((item) => networkIdleLines.includes(item.line))) {
        expect(fire.message).toContain(NETWORK_IDLE);
      }
      expect(syntax[0].message).toMatch(
        /See https?:\/\/\S+\/lint-plugins\/ok-rules\/README\.md#playwright-fixed-waits$/,
      );
      expect(linesOf(path, 'ok(playwright-prefer-to-have-count)'), path).toEqual(
        appSpec ? [5] : [],
      );
    }
    expect(linesOf(adjacentHelper, SYNTAX)).toEqual([]);
    expect(linesOf(adjacentHelper, 'ok(playwright-prefer-to-have-count)')).toEqual([]);
  });

  test('checks network idle literals and wrapped callees in colocated Playwright specs', () => {
    expectLinted(run);
    const networkIdleLines = (path) =>
      run.fires
        .filter(
          (fire) =>
            fire.file === path && fire.code === SYNTAX && fire.message.includes(NETWORK_IDLE),
        )
        .map((fire) => fire.line);
    expect(networkIdleLines(typedSpec)).toEqual([
      1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27,
    ]);
    expect(networkIdleLines(browserTest)).toEqual([]);
  });

  test('keeps the app-specific bans inside the two app suites', () => {
    expect(linesOf(OUTSIDE_SPEC, SYNTAX)).toEqual([2]);
    expect(linesOf(OUTSIDE_SPEC, IMPORT)).toEqual([]);
    expect(
      run.fires.filter((fire) => fire.file === APP_MODULE && [SYNTAX, IMPORT].includes(fire.code)),
    ).toEqual([]);
  });

  test('both e2e roots the bans name exist in the tree', () => {
    expect(
      scopedFilesMissing(PLAYWRIGHT_SPECS.map((glob) => glob.replace('/**/*.e2e.ts', ''))),
    ).toEqual([]);
  });
});

describe('a page-function module holds nothing the stringified function could reach outside itself', () => {
  const SYNTAX = 'eslint-js(no-restricted-syntax)';
  const [MODULE] = PAGE_FUNCTION_MODULES;
  const NEIGHBOR = 'packages/app/tests/stress/_helpers/planted-neighbor.ts';
  const SHAPE = 'page.evaluate sends a page function to the browser as its source text';
  const SECOND = 'A page-function module exports one function';
  const IMAGE = 'A remote placeholder image fails offline';
  const WINDOW = "Do not use `typeof window !== 'undefined'` inside useEffect";
  const source = [
    "import type { Page } from '@playwright/test';",
    "import { type Locator } from '@playwright/test';",
    "import { expect } from '@playwright/test';",
    'const SETTLE_MS = 15_000;',
    'function settleMs(): number {',
    '  return SETTLE_MS;',
    '}',
    "export type Kind = 'covers-document' | 'partial';",
    'type Local = Kind;',
    'export interface Reading {',
    '  kind: Local;',
    '}',
    'export function probe(target: Page | Locator | string): Reading {',
    '  useEffect(() => typeof window);',
    "  return { kind: String(target) && settleMs() > 0 && expect ? 'covers-document' : 'partial' };",
    '}',
    'export function second(): string {',
    "  return 'https://picsum.photos/1';",
    '}',
    'export const READY = true;',
    'export { probe as readProbe };',
    'export type { Reading as ProbeReading };',
    '',
  ].join('\n');
  const run = lintAtProductionPaths({ [MODULE]: source, [NEIGHBOR]: source });
  const firesIn = (file) =>
    run.fires
      .filter((fire) => fire.file === file && fire.code === SYNTAX)
      .map((fire) => ({ at: `${fire.line}:${fire.column}`, message: fire.message }));

  test('refuses value imports, module-scope values and a second function, and leaves type-only imports, types and the one page function alone', () => {
    expectLinted(run);
    const fires = firesIn(MODULE);
    expect(fires.filter((fire) => fire.message.includes(SHAPE)).map((fire) => fire.at)).toEqual([
      '2:1',
      '3:1',
      '4:1',
      '5:1',
      '17:1',
      '20:1',
      '21:1',
    ]);
    expect(fires.filter((fire) => fire.message.includes(SECOND)).map((fire) => fire.at)).toEqual([
      '17:1',
    ]);
  });

  test('keeps the base and e2e-root syntax bans in the module', () => {
    const at = (needle) =>
      firesIn(MODULE)
        .filter((fire) => fire.message.includes(needle))
        .map((fire) => fire.at);
    expect(at(WINDOW)).toEqual(['14:26']);
    expect(at(IMAGE)).toEqual(['18:10']);
  });

  test('leaves the other helper modules beside it alone', () => {
    expect(firesIn(NEIGHBOR)).toEqual([
      { at: '14:26', message: expect.stringContaining(WINDOW) },
      { at: '18:10', message: expect.stringContaining(IMAGE) },
    ]);
  });

  test('every module the shape names exists in the tree', () => {
    expect(PAGE_FUNCTION_MODULES).toHaveLength(1);
    expect(scopedFilesMissing(PAGE_FUNCTION_MODULES)).toEqual([]);
  });
});
