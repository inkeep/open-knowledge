import type { SaveFileRequest } from '@inkeep/openknowledge-core/desktop-bridge';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { Editor, EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider as BaseTooltipProvider } from '@/components/ui/base-tooltip';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHostOptions,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { syncedFolderActive } from '@/lib/synced-folder';
import { assetItem, filesAnswer, folderItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorDocName } from '../extensions/doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from '../extensions/shared';
import { FileBubbleButtons } from './FileBubbleButtons';

const DOC_NAME = 'notes/overview';
const FILE = '<File src="./field%20notes.zip" name="Field notes.zip" />';
const BRAIN_FILE = '<File src="/notes/field%20notes.zip" name="Field notes.zip" />';
const EXTERNAL_FILE =
  '<File src="https://files.example.test/field-notes.zip" name="Field notes.zip" />';

function showDeviceBrain() {
  const reveals: string[] = [];
  const saves: SaveFileRequest[] = [];
  const opened: string[] = [];
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    shell: {
      revealAsset: async (path: string) => {
        reveals.push(path);
        return { ok: true };
      },
      saveFile: async (request: SaveFileRequest) => {
        saves.push(request);
        return { status: 'cancelled' };
      },
      openExternal: async (href: string) => {
        opened.push(href);
      },
    },
  });
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
  });
  enterBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d') ??
        expect.unreachable('the fixture brain ID parses'),
    },
    server: 'http://127.0.0.1:54321',
  });
  return { reveals, saves, opened };
}

async function tooltipText(button: HTMLElement) {
  await userEvent.hover(button);
  const tooltip = page.getByText(button.getAttribute('aria-label') ?? '', { exact: true });
  await expect.element(tooltip).toBeVisible();
  return tooltip.element().textContent;
}

function showCloudBrain(options: DesktopCloudHostOptions) {
  const host = installDesktopCloudHost(options);
  onTestFinished(() => host.uninstall());
  return host;
}

function selectFileCard(markdown = FILE, withListing = false) {
  const extensions = scopeExtensionsToDocument(sharedExtensions, DOC_NAME);
  const editor = new Editor({
    extensions,
    content: new MarkdownManager({ extensions }).parse(markdown, { sourcePath: DOC_NAME }),
  });
  onTestFinished(() => editor.destroy());
  setEditorDocName(editor, DOC_NAME);
  const content = (
    <TooltipProvider>
      <BaseTooltipProvider>
        <EditorContent editor={editor} />
        <section aria-label="File actions">
          <FileBubbleButtons editor={editor} />
        </section>
      </BaseTooltipProvider>
    </TooltipProvider>
  );
  renderWithI18n(withListing ? <PageListProvider>{content}</PageListProvider> : content);
  act(() => {
    editor.commands.setNodeSelection(0);
    editor.view.focus();
  });
  return {
    editor,
    toolbar: within(screen.getByRole('region', { name: 'File actions' })),
  };
}

test('the toolbar reveals a page-relative file in a brain on this computer without asking to save', async () => {
  const { reveals, saves } = showDeviceBrain();
  const { editor, toolbar } = selectFileCard();
  const button = await toolbar.findByRole('button');

  const tooltip = await tooltipText(button);
  expect(document.activeElement).toBe(editor.view.dom);
  await userEvent.click(button);

  expect({ label: button.getAttribute('aria-label'), reveals, saves: saves.length }).toEqual({
    label: 'Reveal in Finder',
    reveals: ['notes/field notes.zip'],
    saves: 0,
  });
  expect(tooltip).toBe('Reveal in Finder');
  expect(document.activeElement).toBe(editor.view.dom);
});

test('the toolbar reveals a wiki-embedded file by the literal name its target spells', async () => {
  const { reveals } = showDeviceBrain();
  const { toolbar } = selectFileCard('![[100%20done.zip]]');

  await userEvent.click(await toolbar.findByRole('button', { name: 'Reveal in Finder' }));

  expect(reveals).toEqual(['notes/100%20done.zip']);
});

test('the toolbar reveals a listed wiki attachment when Cloud folder sync starts without asking to save', async () => {
  const host = showCloudBrain({ bound: false, agent: 'running', platform: 'win32' });
  host.answerDownload({ status: 'cancelled' });
  host.endpoint.answerCloud(
    'brains.files.list',
    filesAnswer([
      folderItem('attachments', { hasChildren: true }),
      assetItem('attachments/field notes.zip', {
        assetClass: 'zip',
        size: 128,
        updatedAt: '2026-10-01T00:00:00.000Z',
      }),
    ]),
  );
  const { toolbar } = selectFileCard('![[field notes.zip]]', true);
  expect(await screen.findByRole('link', { name: /^field notes\.zip/ })).toBeTruthy();
  const button = await toolbar.findByRole('button', { name: 'Download file' });
  expect(button).toBeEnabled();

  act(() => host.setBound(true));
  await expect.poll(syncedFolderActive).toBe(true);
  const tooltip = await tooltipText(button);
  await userEvent.click(button);

  expect({
    label: button.getAttribute('aria-label'),
    reveals: host.syncedReveals,
    saves: host.downloads.length,
  }).toEqual({
    label: 'Reveal in File Explorer',
    reveals: [{ kind: 'asset', relPath: 'attachments/field notes.zip' }],
    saves: 0,
  });
  expect(tooltip).toBe('Reveal in File Explorer');
});

test("the toolbar reports when a Cloud file hasn't reached the synced folder without asking to save", async () => {
  const host = showCloudBrain({ bound: true, agent: 'running', platform: 'linux' });
  host.answerSyncedReveal({ ok: false, reason: 'not-in-folder' });
  renderWithI18n(<BaseToaster />);
  const { toolbar } = selectFileCard(BRAIN_FILE);
  await expect.poll(syncedFolderActive).toBe(true);
  const button = await toolbar.findByRole('button');

  const tooltip = await tooltipText(button);
  await userEvent.click(button);

  const notice = await screen.findByText(
    /^(This item isn't on this computer yet|Downloaded Field notes\.zip)$/,
  );
  expect(notice).toBeVisible();
  expect({
    label: button.getAttribute('aria-label'),
    notice: notice.textContent,
    reveals: host.syncedReveals,
    saves: host.downloads.length,
  }).toEqual({
    label: 'Open containing folder',
    notice: "This item isn't on this computer yet",
    reveals: [{ kind: 'asset', relPath: 'notes/field notes.zip' }],
    saves: 0,
  });
  expect(tooltip).toBe('Open containing folder');
});

test('the toolbar asks to save a Cloud file when the brain has no synced folder', async () => {
  const host = showCloudBrain({ bound: false, agent: 'running' });
  host.answerDownload({ status: 'cancelled' });
  const { toolbar } = selectFileCard(BRAIN_FILE);
  const button = await toolbar.findByRole('button', { name: 'Download file' });
  expect(await tooltipText(button)).toBe('Download file');

  await userEvent.click(button);

  expect(host.downloads).toEqual([
    { name: 'Field notes.zip', source: { host: 'cloud', path: 'notes/field notes.zip' } },
  ]);
  expect(host.syncedReveals).toEqual([]);
});

test('the toolbar asks to save a retired asset link of the shown Cloud brain under its stored name', async () => {
  const host = showCloudBrain({ bound: false, agent: 'running' });
  host.answerDownload({ status: 'cancelled' });
  const { toolbar } = selectFileCard(
    `<File src="https://cloud.example/brains/${DESKTOP_CLOUD_BRAIN_ID}/api/asset?path=exports%2Fdeck.zip" />`,
  );

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  expect(host.downloads).toEqual([
    { name: 'deck.zip', source: { host: 'cloud', path: 'exports/deck.zip' } },
  ]);
});

test('the toolbar still opens an external address in the system browser on a brain on this computer', async () => {
  const { reveals, saves, opened } = showDeviceBrain();
  const { toolbar } = selectFileCard(EXTERNAL_FILE);

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  expect({ reveals, saves, opened }).toEqual({
    reveals: [],
    saves: [],
    opened: ['https://files.example.test/field-notes.zip'],
  });
});

test('the toolbar says it could not download a file whose link does not parse on a brain on this computer', async () => {
  const { reveals, saves, opened } = showDeviceBrain();
  renderWithI18n(<BaseToaster />);
  const { toolbar } = selectFileCard(
    '<File src="https://files.example.test:99999/report.zip" name="report.zip" />',
  );

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  await expect.element(page.getByText("Couldn't download report.zip")).toBeVisible();
  expect({ reveals, saves, opened }).toEqual({ reveals: [], saves: [], opened: [] });
});

test.each([
  {
    site: 'a Cloud brain in a browser tab',
    route: '/brains/example/',
    markdown: BRAIN_FILE,
    href: '/v1/brains/example/assets/download?path=%2Fnotes%2Ffield%20notes.zip&disposition=attachment&filename=Field%20notes.zip',
  },
  {
    site: 'a local server in a browser tab',
    route: '/',
    markdown: BRAIN_FILE,
    href: '/notes/field%20notes.zip',
  },
  {
    site: 'a browser tab with an external file card',
    route: '/brains/example/',
    markdown: EXTERNAL_FILE,
    href: 'https://files.example.test/field-notes.zip',
  },
])('the toolbar keeps the download address for $site', async ({ route, markdown, href }) => {
  const runnerUrl = window.location.href;
  onTestFinished(() => window.history.replaceState(null, '', runnerUrl));
  window.history.replaceState(null, '', route);
  const downloads: { href: string | null; name: string }[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({ href: this.getAttribute('href'), name: this.download });
  });
  onTestFinished(() => click.mockRestore());
  const { toolbar } = selectFileCard(markdown);
  const button = await toolbar.findByRole('button', { name: 'Download file' });

  expect(fireEvent.mouseDown(button)).toBe(false);
  expect(downloads).toEqual([]);
  await userEvent.click(button);

  expect(downloads).toEqual([{ href, name: 'Field notes.zip' }]);
});

function recordAnchorClicks() {
  const clicked: string[] = [];
  const record = (event: MouseEvent) => {
    if (event.target instanceof HTMLAnchorElement) {
      clicked.push(event.target.href);
      event.preventDefault();
    }
  };
  document.addEventListener('click', record, true);
  onTestFinished(() => document.removeEventListener('click', record, true));
  return clicked;
}

test.each([
  { address: 'a javascript: address', src: 'javascript:void(0)' },
  { address: 'a mixed-case javascript: address', src: 'JaVaScRiPt:void(0)' },
  { address: 'a javascript: address after a space', src: ' javascript:void(0)' },
  { address: 'a javascript: address split by a tab', src: 'java\tscript:void(0)' },
  { address: 'a javascript: address after U+0001', src: '\u0001javascript:void(0)' },
  { address: 'a vbscript: address', src: 'vbscript:msgbox(1)' },
  { address: 'a data: address', src: 'data:text/plain,report' },
  { address: 'a file: address', src: 'file:///tmp/report.zip' },
  { address: 'a blob: address', src: 'blob:https://files.example.test/0b8f6c1e' },
])('the toolbar refuses to download a file at $address in a browser tab', async ({ src }) => {
  const clicked = recordAnchorClicks();
  renderWithI18n(<BaseToaster />);
  const { toolbar } = selectFileCard(`<File src="${src}" name="report.zip" />`);

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  expect(clicked).toEqual([]);
  await expect.element(page.getByText("Couldn't download report.zip")).toBeVisible();
});

test('the toolbar names a refused file by the name the page shows', async () => {
  const clicked = recordAnchorClicks();
  renderWithI18n(<BaseToaster />);
  const { toolbar } = selectFileCard(
    '<File src="javascript:alert(document.cookie)" name="report.zip" />',
  );

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  expect(clicked).toEqual([]);
  await expect.element(page.getByText("Couldn't download report.zip")).toBeVisible();
});

test('the toolbar still downloads an https file in a browser tab', async () => {
  const clicked = recordAnchorClicks();
  const { toolbar } = selectFileCard(EXTERNAL_FILE);

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  expect(clicked).toEqual(['https://files.example.test/field-notes.zip']);
});

test('the toolbar asks for a retired asset link of the shown Cloud brain under its stored name in a browser tab', async () => {
  const runnerUrl = window.location.href;
  onTestFinished(() => window.history.replaceState(null, '', runnerUrl));
  window.history.replaceState(null, '', '/brains/example/');
  const downloads: { filename: string | null; name: string }[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({
      filename: new URL(this.href).searchParams.get('filename'),
      name: this.download,
    });
  });
  onTestFinished(() => click.mockRestore());
  const { toolbar } = selectFileCard(
    `<File src="${window.location.origin}/brains/example/api/asset?path=exports%2Fdeck.zip" />`,
  );

  await userEvent.click(await toolbar.findByRole('button', { name: 'Download file' }));

  expect(downloads).toEqual([{ filename: 'deck.zip', name: 'deck.zip' }]);
});
