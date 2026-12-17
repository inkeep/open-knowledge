import { createTargetNamespace } from '@inkeep/openknowledge-core';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { LoneFileLinkOutcome } from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FrontmatterBindingProvider } from '@/components/FrontmatterBindingContext';
import { PropertyInlineLinks } from '@/components/PropertyInlineLinks';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { enterBrain, enterLoneFile } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { markIdentityKey } from './mark-identity';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';
import { toWikiLinkSlug } from './wiki-link-helpers';

const NOTE = 'trip-notes';
const NOTE_HASH = `#/${NOTE}`;
const REPORT = 'file:///Users/ana/Documents/Work/report.pdf';
const BRAIN_ID = '22222222-2222-4222-8222-222222222222';
const LONE_FILE_PATH = '/Users/ana/Documents/trip-notes.md';
const LONE_FILE_DIGEST = await loneFileDigest(LONE_FILE_PATH);
const liveEditors = new Set<Editor>();

beforeEach(() => {
  __resetPageListCacheForTests();
  const pages = createTargetNamespace('document', [NOTE]);
  setPageListCache({
    pages,
    folderPaths: createTargetNamespace('folder', []),
    assetPaths: createTargetNamespace('file', []),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
  window.location.hash = NOTE_HASH;
  renderWithI18n(<BaseToaster />);
});

afterEach(async () => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.location.hash = '';
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

function mountNoteLinkingTo(href: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const extensions = scopeExtensionsToDocument(sharedExtensions, NOTE);
  const editor = new Editor({ element: host, extensions });
  liveEditors.add(editor);
  editor.commands.setContent(
    new MarkdownManager({ extensions }).parse(`See [the report](${href}) today`, {
      sourcePath: NOTE,
    }) as object,
  );
  const layer = getInteractionLayer(editor);
  const nodeId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0];
  const element = host.querySelector<HTMLElement>('[data-link]');
  if (nodeId === undefined || element === null) throw new Error(`setup: no link to ${href}`);
  return { element, nodeId, activeNode: () => layer.getActiveNode() };
}

function desktopWindow(
  windowKind: OkDesktopWindowKind,
  openFileLink: () => LoneFileLinkOutcome | Promise<LoneFileLinkOutcome> = () => 'opened',
) {
  const desktop = installDesktopBridgeStandIn({
    windowKind,
    answers: { openFileLink, openLink: () => 'opened', openExternal: () => undefined },
  });
  if (windowKind === 'lone-file') {
    enterLoneFile(
      {
        origin: location.origin,
        documentName: NOTE,
        fileName: 'trip-notes.md',
        path: LONE_FILE_PATH,
      },
      LONE_FILE_DIGEST,
    );
  } else {
    enterBrain({
      brain: {
        host: 'device',
        brainId: parseDeviceBrainId(BRAIN_ID) ?? expect.unreachable('a brain ID'),
      },
      server: location.origin,
    });
  }
  return desktop;
}

describe('a click on a file: link in a property in the desktop app', () => {
  test.each([
    { name: 'a brain window', windowKind: 'main' },
    { name: 'a single-file window', windowKind: 'lone-file' },
  ] as const)('in $name hands the address to desktop to open the file', async ({ windowKind }) => {
    const desktop = desktopWindow(windowKind);
    const { getByRole } = renderWithI18n(
      <FrontmatterBindingProvider binding={null} documentPath={NOTE}>
        <PropertyInlineLinks text={`see [the report](${REPORT}) today`} />
      </FrontmatterBindingProvider>,
    );

    await userEvent.click(getByRole('link', { name: 'the report' }));

    await waitFor(() => expect(desktop.requests.openFileLink).toEqual([REPORT]));
    expect(desktop.requests.openExternal).toEqual([]);
    expect(desktop.requests.openLink).toEqual([]);
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('passes a bare Windows drive path to the local brain file opener', async () => {
    const drivePath = 'C:/Trips/itinerary.pdf';
    const windowsFileUrl = 'file:///C:/Trips/itinerary.pdf';
    const parse = URL.parse.bind(URL);
    vi.spyOn(URL, 'parse').mockImplementation((url, base) =>
      url === drivePath && base === undefined ? new URL(windowsFileUrl) : parse(url, base),
    );
    const desktop = desktopWindow('main');
    const { getByRole } = renderWithI18n(
      <FrontmatterBindingProvider binding={null} documentPath={NOTE}>
        <PropertyInlineLinks text={`see [the itinerary](${drivePath}) today`} />
      </FrontmatterBindingProvider>,
    );
    const link = getByRole('link', { name: 'the itinerary' });
    expect(link.getAttribute('href')).toBe(drivePath);

    await userEvent.click(link);

    expect({
      openFileLink: desktop.requests.openFileLink,
      openExternal: desktop.requests.openExternal,
    }).toEqual({ openFileLink: [windowsFileUrl], openExternal: [] });
  });
});

describe('a click on a file: link in the desktop app', () => {
  test.each([
    { name: 'a brain window', windowKind: 'main' },
    { name: 'a single-file window', windowKind: 'lone-file' },
  ] as const)('in $name hands the address to desktop to open the file', async ({ windowKind }) => {
    const desktop = desktopWindow(windowKind);
    const link = mountNoteLinkingTo(REPORT);

    await userEvent.click(link.element);

    await waitFor(() => expect(desktop.requests.openFileLink).toEqual([REPORT]));
    expect(desktop.requests.openExternal).toEqual([]);
    expect(desktop.requests.openLink).toEqual([]);
    expect(link.activeNode()).toBeNull();
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a Cmd/Ctrl-click opens the file the way a plain click does', async () => {
    const desktop = desktopWindow('main');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNoteLinkingTo(REPORT);

    await userEvent.click(link.element, { modifiers: ['ControlOrMeta'] });

    await waitFor(() => expect(desktop.requests.openFileLink).toEqual([REPORT]));
    expect(open).not.toHaveBeenCalled();
  });

  test('a double-click opens the file once', async () => {
    const desktop = desktopWindow('main');
    const link = mountNoteLinkingTo(REPORT);
    const clicks = recordPressCounts('click');

    await userEvent.dblClick(link.element);

    await waitFor(() => expect(clicks()).toEqual([1, 2]));
    expect(desktop.requests.openFileLink).toEqual([REPORT]);
  });

  test.each([
    { outcome: 'not-found', message: "Couldn't find Q3 report.pdf." },
    { outcome: 'blocked', message: "Q3 report.pdf can't be opened from here." },
    { outcome: 'failed', message: "Couldn't open Q3 report.pdf." },
  ] as const)('a $outcome answer names the file in a toast', async ({ outcome, message }) => {
    desktopWindow('main', () => outcome);
    const link = mountNoteLinkingTo('file:///Users/ana/Q3%20report.pdf');

    await userEvent.click(link.element);

    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toContain(message));
  });

  test('a refusal names the file when its address holds a % that starts no escape', async () => {
    desktopWindow('main', () => 'blocked');
    const link = mountNoteLinkingTo('file:///Users/ana/100%.pdf');

    await userEvent.click(link.element);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toContain(
        "100%.pdf can't be opened from here.",
      ),
    );
  });

  test('an opened file shows no toast', async () => {
    const held = Promise.withResolvers<LoneFileLinkOutcome>();
    const desktop = desktopWindow('main', () => held.promise);
    const notices = vi.spyOn(toast, 'show');
    const control = await act(async () => toast.show({ title: 'Existing notice' }));
    expect(shownNotices().map(({ title }) => title)).toEqual(['Existing notice']);
    expect(notices).toHaveBeenCalledOnce();
    await act(async () => toast.clear(control));
    notices.mockClear();
    const link = mountNoteLinkingTo(REPORT);

    await userEvent.click(link.element);

    await waitFor(() => expect(desktop.requests.openFileLink).toHaveLength(1));
    await act(async () => held.resolve('opened'));
    expect(notices).not.toHaveBeenCalled();
  });

  test.each([
    { outcome: 'opened', after: [] },
    { outcome: 'not-found', after: ["Couldn't find Plan.md."] },
  ] as const)(
    'a link to a Markdown file says it is opening, then shows the $outcome answer in its place',
    async ({ outcome, after }) => {
      const held = Promise.withResolvers<LoneFileLinkOutcome>();
      desktopWindow('main', () => held.promise);
      const link = mountNoteLinkingTo('file:///Users/ana/Plan.md');

      await userEvent.click(link.element);

      await waitFor(() =>
        expect(shownNotices().map(({ title }) => title)).toEqual(['Opening Plan.md…']),
      );
      held.resolve(outcome);
      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual(after));
    },
  );

  test('in a window showing a Cloud brain opens nothing and shows the link controls instead', async () => {
    const desktop = desktopWindow('main');
    enterBrain({
      brain: {
        host: 'cloud',
        account: {
          server: parseCloudServer('https://ok.example.com') ?? expect.unreachable('a server'),
          accountId: 'usr_ana',
        },
        workspaceId: 'workspace',
        brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('a brain ID'),
      },
      name: 'Field notes',
    });
    const link = mountNoteLinkingTo(REPORT);

    await userEvent.click(link.element);

    await waitFor(() => expect(link.activeNode()).toBe(link.nodeId));
    expect(desktop.requests.openFileLink).toEqual([]);
  });
});

describe('a click on a file: link in the browser', () => {
  test('opens nothing and shows the link controls instead', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNoteLinkingTo(REPORT);

    await userEvent.click(link.element);

    await waitFor(() => expect(link.activeNode()).toBe(link.nodeId));
    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });
});
