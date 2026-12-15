import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/brain-api-fetch', () => ({
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, { body }: { body?: unknown } = {}) =>
    fetch(`brain:${operation}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
    }),
}));

const documentState = vi.hoisted(() => ({
  openTabs: [] as string[],
  activeDocName: null as string | null,
  openTarget: (() => {}) as (...args: unknown[]) => void,
  remapTabIds: (() => {}) as (map: (tabId: string) => string) => void,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () =>
    new Proxy(documentState, {
      get: (target, key) => (key in target ? Reflect.get(target, key) : vi.fn()),
    }),
}));

const { SkillRenameDialog } = await import('./SkillRenameDialog');
const { skillFileTabId } = await import('@/editor/editor-tabs');
const { SkillFileRenameDialog } = await import('./SkillFileRenameDialog');

let posts: { path: string; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  posts = [];
  documentState.openTabs = [];
  documentState.activeDocName = null;
  documentState.openTarget = vi.fn();
  documentState.remapTabIds = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://store.test');
      if (init?.method === 'POST') {
        posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        return Response.json({
          committed: true,
          to: '.claude/skills/beta',
          from: 'references/notes.md',
        });
      }
      return Response.json({ skills: [] });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const claudeCopy: SkillsListEntry = {
  name: 'alpha',
  scope: 'project',
  path: '.claude/skills/alpha/SKILL.md',
  installed: true,
  hosts: ['claude'],
  conflictHosts: ['agents'],
  description: 'The .claude one.',
};

test('Rename on the .claude one of two same-named skills sends its folder', async () => {
  render(<SkillRenameDialog skill={claudeCopy} existingNames={new Set()} onOpenChange={vi.fn()} />);

  const input = await screen.findByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'beta');
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toMatchObject({ fromName: 'alpha', toName: 'beta', host: 'claude' });
});

test('renaming a file in the .claude one of two same-named skills sends its folder', async () => {
  render(
    <SkillFileRenameDialog
      target={{ skill: claudeCopy, filePath: 'references/notes.md' }}
      onOpenChange={vi.fn()}
    />,
  );

  const input = await screen.findByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'references/renamed.md');
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toMatchObject({
    name: 'alpha',
    from: 'references/notes.md',
    to: 'references/renamed.md',
    host: 'claude',
  });
});

test("renaming the .claude one of two same-named skills leaves the .agents one's tabs alone", async () => {
  const agentsFile = skillFileTabId({
    scope: 'project',
    name: 'alpha',
    path: 'references/notes.md',
    host: 'agents',
  });
  const claudeFile = skillFileTabId({
    scope: 'project',
    name: 'alpha',
    path: 'references/notes.md',
    host: 'claude',
  });
  documentState.activeDocName = '.agents/skills/alpha/SKILL';
  documentState.openTabs = ['.agents/skills/alpha/SKILL', agentsFile, claudeFile];
  const remaps: ((tabId: string) => string)[] = [];
  documentState.remapTabIds = (map) => {
    remaps.push(map);
  };
  render(<SkillRenameDialog skill={claudeCopy} existingNames={new Set()} onOpenChange={vi.fn()} />);

  const input = await screen.findByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'beta');
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await waitFor(() => expect(remaps).toHaveLength(1));
  expect(documentState.openTarget).not.toHaveBeenCalled();
  expect(remaps[0]?.(agentsFile)).toBe(agentsFile);
  expect(remaps[0]?.(claudeFile)).toBe(
    skillFileTabId({ scope: 'project', name: 'beta', path: 'references/notes.md', host: 'claude' }),
  );
});
