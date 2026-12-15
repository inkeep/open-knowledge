import {
  type LoneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  type ScopedStorageScope,
} from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test } from 'vitest';
import { hydrateEditorWorkspace, NO_RECORDED_TAB_IDS } from './editor-panes';
import {
  createEditorTabSessionState,
  editorTabSessionItem,
  readEditorTabSession,
  writeEditorTabSession,
} from './editor-tabs';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
const CLOUD_BRAIN = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LOCAL_BRAIN = issued(parseDeviceBrainId('11111111-2222-4333-8444-555555555555'));
const OTHER_LOCAL_BRAIN = issued(parseDeviceBrainId('66666666-7777-4888-9999-aaaaaaaaaaaa'));

function localBrain(brainId = LOCAL_BRAIN): ScopedStorageScope {
  return { per: 'brain', brain: { host: 'device', brainId } };
}

function cloudBrain(accountId: string): ScopedStorageScope {
  return {
    per: 'brain',
    brain: { host: 'cloud', account: { server: SERVER, accountId }, brainId: CLOUD_BRAIN },
  };
}

function tabsOn(...openTabs: string[]) {
  return createEditorTabSessionState(
    hydrateEditorWorkspace({
      panes: [
        {
          id: 'pane-main',
          openTabs,
          pinnedTabIds: [],
          activeTabId: openTabs[0] ?? null,
          size: 100,
        },
      ],
      focusedPaneId: 'pane-main',
    }),
    NO_RECORDED_TAB_IDS,
  );
}

function openTabsOf(state: ReturnType<typeof readEditorTabSession>): string[] {
  return state.panes.flatMap((pane) => pane.openTabs);
}

afterEach(() => {
  localStorage.clear();
});

test('a session with extensionless names resets even when a name matches a new document path', () => {
  localStorage.setItem(
    'ok@local/11111111-2222-4333-8444-555555555555:editor-tabs-v2',
    JSON.stringify(tabsOn('notes/plan.md', 'notes/other')),
  );
  const item = editorTabSessionItem(localBrain());
  expect(openTabsOf(readEditorTabSession(item))).toEqual([]);

  const next = tabsOn('notes/plan.md.md', 'notes/other.mdx');
  writeEditorTabSession(item, next);
  expect(readEditorTabSession(item)).toEqual(next);
});

test("a local brain's tabs are kept under that brain and read back, apart from another local brain", () => {
  writeEditorTabSession(editorTabSessionItem(localBrain()), tabsOn('notes/plan'));

  expect(Object.keys(localStorage)).toEqual([
    'ok@local/11111111-2222-4333-8444-555555555555:editor-tabs-v3',
  ]);
  expect(openTabsOf(readEditorTabSession(editorTabSessionItem(localBrain())))).toEqual([
    'notes/plan',
  ]);
  expect(
    openTabsOf(readEditorTabSession(editorTabSessionItem(localBrain(OTHER_LOCAL_BRAIN)))),
  ).toEqual([]);
});

test("a Cloud brain's tabs are kept under the brain and its account, apart from an account whose id begins the same", () => {
  writeEditorTabSession(editorTabSessionItem(cloudBrain('usr_1')), tabsOn('notes/plan'));

  expect(Object.keys(localStorage)).toEqual([
    'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:editor-tabs-v3',
  ]);
  expect(openTabsOf(readEditorTabSession(editorTabSessionItem(cloudBrain('usr_12'))))).toEqual([]);
  expect(openTabsOf(readEditorTabSession(editorTabSessionItem(cloudBrain('usr_1'))))).toEqual([
    'notes/plan',
  ]);
});

test("a lone file's tabs are kept under the file", () => {
  const digest = '0123456789abcdef' as LoneFileDigest;
  writeEditorTabSession(editorTabSessionItem({ per: 'lone-file', digest }), tabsOn('todo'));

  expect(Object.keys(localStorage)).toEqual(['ok@file/0123456789abcdef:editor-tabs-v3']);
});

test('with no brain shown nothing is written or read', () => {
  writeEditorTabSession(editorTabSessionItem(undefined), tabsOn('notes/plan'));

  expect(localStorage.length).toBe(0);
  expect(openTabsOf(readEditorTabSession(editorTabSessionItem(undefined)))).toEqual([]);
});

test('a saved record that is not JSON reads as no tabs', () => {
  localStorage.setItem('ok@local/11111111-2222-4333-8444-555555555555:editor-tabs-v3', '{"panes":');

  expect(openTabsOf(readEditorTabSession(editorTabSessionItem(localBrain())))).toEqual([]);
});

test('a note window keeps no tab record, so it never overwrites its brain main window tabs', () => {
  writeEditorTabSession(editorTabSessionItem(localBrain(), 'main'), tabsOn('notes/plan'));
  writeEditorTabSession(editorTabSessionItem(localBrain(), 'note'), tabsOn('scratch'));

  expect(editorTabSessionItem(localBrain(), 'note')).toBeUndefined();
  expect(openTabsOf(readEditorTabSession(editorTabSessionItem(localBrain(), 'main')))).toEqual([
    'notes/plan',
  ]);
});
