import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { brainKey, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainDestination } from '@inkeep/openknowledge-core/shell-bridge';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { subscribeToOpenAgentChatRequests } from '@/comments/open-agent-chat';
import { openBrainWindow } from '@/components/brain-window.test-helper';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { desktopWindowRouter } from './window-router';

const DOCUMENTS = ['note', 'notes/idea', '.claude/skills/demo/SKILL'] as const;

function documentText(docName: string): string {
  return `This is the ${docName} page.`;
}

async function openDeviceBrainWindow(documents: readonly string[] = DOCUMENTS) {
  const id = crypto.randomUUID();
  const brainId = parseDeviceBrainId(id) ?? assert.fail('the fixture brain id is invalid');
  const opened = await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    brainId: id,
    documents,
    documentText,
  });
  return { opened, brain: { host: 'device', brainId } as const };
}

function routesHeard(): string[] {
  const heard: string[] = [];
  onTestFinished(subscribeRoute(() => heard.push(currentRoute())));
  return heard;
}

async function landInShownBrain(destination: BrainDestination, route: string) {
  const { opened, brain } = await openDeviceBrainWindow();
  for (const doc of DOCUMENTS) expect(document.body.textContent).not.toContain(documentText(doc));
  expect(currentRoute()).not.toBe(route);
  const heard = routesHeard();
  opened.bridge.sendTarget({ kind: 'brain', brain, destination });
  await expect.poll(() => heard).toContain(route);
}

test.for([
  ['a file the brain serves', 'notes/idea', 'notes/idea.md', '#/notes/idea.md'],
  [
    'a skill file in the brain',
    '.claude/skills/demo/SKILL',
    '.claude/skills/demo/SKILL.md',
    '#/.claude/skills/demo/SKILL.md',
  ],
] as const)(
  'Open file… on %s, sent to the window already showing that device brain, opens it in the editor',
  async ([, doc, path, route]) => {
    await landInShownBrain({ kind: 'doc', path: storedDocumentPath(path) }, route);

    await expect.element(page.getByText(documentText(doc), { exact: true })).toBeVisible();
  },
);

test.for([
  ['a link to a folder', { kind: 'folder', folder: 'notes' }, '#/notes/'],
  ['an agent reply notification', { kind: 'thread', thread: 'thread-1' }, '#/?thread=thread-1'],
] as const)(
  '%s, sent to the window already showing that device brain, reaches its route listeners',
  async ([, destination, route]) => {
    await landInShownBrain(destination, route);
  },
);

test.for([
  ['an agent session notification', { kind: 'agent-session', agentSession: 'chat-1' }],
  ['Recent brain, which names no destination', undefined],
] as const)(
  '%s, sent to the window already showing that device brain, leaves the file open in its editor',
  async ([, destination]) => {
    const { opened, brain } = await openDeviceBrainWindow();
    await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
    const fileText = page.getByText(documentText('note'), { exact: true });
    await expect.element(fileText).toBeVisible();
    expect(currentRoute()).toBe('#/note.md');
    const chatsRequested: string[] = [];
    onTestFinished(
      subscribeToOpenAgentChatRequests((chat) => chatsRequested.push(chat), brainKey(brain)),
    );

    const delivery = opened.bridge.sendTarget(
      destination === undefined ? { kind: 'brain', brain } : { kind: 'brain', brain, destination },
    );
    await expect
      .poll(() => opened.bridge.requests.reports.some(({ settled }) => (settled ?? 0) >= delivery))
      .toBe(true);
    expect(chatsRequested).toEqual(destination === undefined ? [] : [destination.agentSession]);

    expect(currentRoute()).toBe('#/note.md');
    await expect.element(fileText).toBeVisible();
  },
);

test("Recent brain, sent to a window showing that device brain's settings, takes the window to the brain's editor", async () => {
  const { opened, brain } = await openDeviceBrainWindow();
  const brainPage = `/this-device/${brain.brainId}/`;
  await desktopWindowRouter().navigate({ href: `${brainPage}?settings=preferences` });
  await opened.shownAt(brainPage);
  await expect.element(page.getByTestId('brain-settings-dialog')).toBeVisible();

  const delivery = opened.bridge.sendTarget({ kind: 'brain', brain });
  await expect
    .poll(() => opened.bridge.requests.reports.some(({ settled }) => (settled ?? 0) >= delivery))
    .toBe(true);

  expect(desktopWindowRouter().state.location.pathname).toBe(brainPage);
  expect(desktopWindowRouter().state.location.search).toEqual({});
  await expect.element(page.getByTestId('brain-settings-dialog')).not.toBeInTheDocument();
});

const TAB_DOCUMENTS = ['note', 'plan', 'agenda', 'draft'] as const;

function editorText(doc: string) {
  return page.getByText(documentText(doc), { exact: true });
}

function tabCloseButton(doc: string) {
  return page.getByRole('button', { name: `Close ${doc}.md`, exact: true });
}

async function clickInSidebar(doc: string) {
  await page.getByRole('treeitem', { name: `${doc}.md`, exact: true }).click();
  await expect.element(editorText(doc)).toBeVisible();
}

test.for([['Open file…'], ['a sidebar click']] as const)(
  'Open file… on a file reached earlier with Back, after %s opened another, opens it in a tab the next sidebar click does not replace',
  async ([opensOther]) => {
    const { opened, brain } = await openDeviceBrainWindow(TAB_DOCUMENTS);
    const openFile = async (doc: string) => {
      opened.bridge.sendTarget({
        kind: 'brain',
        brain,
        destination: { kind: 'doc', path: storedDocumentPath(`${doc}.md`) },
      });
      await expect.element(editorText(doc)).toBeVisible();
    };
    await clickInSidebar('note');
    await clickInSidebar('agenda');
    await expect.element(tabCloseButton('agenda')).toBeInTheDocument();
    expect(tabCloseButton('note').elements()).toHaveLength(0);

    window.history.back();
    await expect.poll(currentRoute).toBe('#/note.md');
    await expect.element(editorText('note')).toBeVisible();

    if (opensOther === 'Open file…') await openFile('plan');
    else await clickInSidebar('plan');
    await openFile('note');
    expect(currentRoute()).toBe('#/note.md');

    await clickInSidebar('draft');
    await expect.element(tabCloseButton('draft')).toBeInTheDocument();
    expect(tabCloseButton('note').elements()).toHaveLength(1);
  },
);
