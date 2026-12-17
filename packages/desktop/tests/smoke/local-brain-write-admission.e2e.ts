import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_RUNTIME_VERSION_FALLBACK,
  clientVersionHeaders,
} from '@inkeep/openknowledge-core/client-version';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { openFolderInWindow, showLocalBrain } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { editorBody } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const FROM_THE_PAGE = 'Written by the app page.';
const FROM_THE_FRAME = 'Written from a sandboxed frame.';

const servedDocumentSchema = z.object({
  document: z.object({ id: z.string() }),
  content: z.string(),
});

async function servedDocument(origin: string, documentPath: string) {
  const response = await fetch(
    `${origin}/v1/brains/local/documents/content?path=${encodeURIComponent(`${documentPath}.md`)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return servedDocumentSchema.parse(await response.json());
}

async function readServedDocument(origin: string, documentPath: string): Promise<string> {
  return (await servedDocument(origin, documentPath)).content;
}

interface PageRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function pageRequest(url: string, body: Record<string, unknown>): PageRequest {
  return {
    url,
    headers: {
      'content-type': 'application/json',
      ...clientVersionHeaders({
        connectionType: 'desktop',
        runtimeVersion: CLIENT_RUNTIME_VERSION_FALLBACK,
      }),
    },
    body: JSON.stringify(body),
  };
}

function writeRequest(origin: string, documentId: string, content: string): PageRequest {
  return pageRequest(
    `${origin}/v1/brains/local/documents/${encodeURIComponent(documentId)}/content/write`,
    { content, mode: 'append' },
  );
}

function createRequest(origin: string, documentPath: string, content: string): PageRequest {
  return pageRequest(`${origin}/v1/brains/local/documents`, {
    path: `${documentPath}.md`,
    content,
  });
}

function writeFromPage(page: Page, request: PageRequest): Promise<number> {
  return page.evaluate(
    async ({ url, headers, body }) => (await fetch(url, { method: 'POST', headers, body })).status,
    request,
  );
}

function framedWriteDocument(request: PageRequest): string {
  const attempt = [
    `fetch(${JSON.stringify(request.url)}, { method: 'POST', headers: ${JSON.stringify(request.headers)}, body: ${JSON.stringify(request.body)} })`,
    "  .then((response) => { document.getElementById('attempt').textContent = 'answered ' + response.status; })",
    "  .catch(() => { document.getElementById('attempt').textContent = 'refused'; });",
  ].join('\n');
  return [
    '# Framed write',
    '',
    '```html preview',
    '<div id="attempt">waiting</div>',
    `<script>${attempt}</script>`,
    '```',
    '',
  ].join('\n');
}

async function launchWithMarkdown(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  markdown: string,
) {
  const home = mkdtempSync(join(tmpdir(), 'ok-restart-editor-home-'));
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-restart-editor-'));
  writeFileSync(join(brainDir, 'start.md'), markdown);
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: pickedFoldersEnv(brainDir),
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [brainDir, home] });
  const page = await waitForWindowByMode(app, 'main');
  return { page, projectDir: brainDir };
}

test.describe("a local brain's writes in a real window", () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test("admits a write from the app's own page and refuses one from a sandboxed child frame in that window", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-brain-write-home-'));
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-brain-write-'));
    writeFileSync(join(brainDir, 'target.md'), '# Target\n\nUntouched.\n');

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: pickedFoldersEnv(brainDir),
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });
    const page = await waitForWindowByMode(app, 'main');
    const { brainId, origin } = await openFolderInWindow(
      page,
      brainDir,
      storedDocumentPath('target.md'),
    );

    const targetId = (await servedDocument(origin, 'target')).document.id;
    expect(await writeFromPage(page, writeRequest(origin, targetId, FROM_THE_PAGE))).toBe(200);
    await expect
      .poll(() => readServedDocument(origin, 'target'), { timeout: 15_000 })
      .toContain(FROM_THE_PAGE);

    const framed = writeRequest(origin, targetId, FROM_THE_FRAME);
    const placed = createRequest(origin, 'framed', framedWriteDocument(framed));
    expect(await writeFromPage(page, placed)).toBe(201);
    await showLocalBrain(page, brainId, storedDocumentPath('framed.md'));
    const attempt = page.frameLocator('iframe[title="HTML preview"]').locator('#attempt');
    await expect(attempt).not.toHaveText('waiting', { timeout: 30_000 });

    const target = await readServedDocument(origin, 'target');
    expect(target, `the framed write ended as: ${await attempt.textContent()}`).not.toContain(
      FROM_THE_FRAME,
    );
    expect(target).toContain(FROM_THE_PAGE);
  });

  test('a focused editor accepts the next key after its local brain server restarts', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, projectDir: brainDir } = await launchWithMarkdown(
      captureStderrFor,
      '# Start\n\nSeed document.\n',
    );
    const { origin } = await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    const editor = editorBody(page);
    await editor.getByText('Seed document.').click();
    await expect(editor).toBeFocused();
    await page.keyboard.press('7');
    await expect.poll(() => readServedDocument(origin, 'start')).toContain('7');

    const recovery = await editor.evaluateHandle((originalEditor) => {
      const selector = '[data-slot="server-restart-recovery"]';
      const state = { originalEditor, sawPanel: false, selector };
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (
              node instanceof Element &&
              (node.matches(selector) || node.querySelector(selector))
            ) {
              state.sawPanel = true;
            }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return { state, stopObserving: () => observer.disconnect() };
    });
    try {
      await expect(editor).toBeFocused();
      expect(await page.evaluate(() => window.okDesktop?.restartServer())).toMatchObject({
        ok: true,
      });
      await page.waitForFunction(
        ({ state }) =>
          state.sawPanel &&
          !state.originalEditor.isConnected &&
          !document.querySelector(state.selector),
        recovery,
        { timeout: 60_000 },
      );
      await expect(editor).toContainText('7');

      const restoredFocus = await editor.evaluate((element) => element === document.activeElement);
      await page.keyboard.press('8');
      expect(
        restoredFocus,
        'the recovered editor held focus before the next window keystroke',
      ).toBe(true);
      await expect(editor).toContainText('8');
      await expect.poll(() => readServedDocument(origin, 'start')).toContain('8');
    } finally {
      await recovery.evaluate(({ stopObserving }) => stopObserving());
      await recovery.dispose();
    }
  });

  test('a sidebar button keeps focus moved there during a local brain server restart', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, projectDir: brainDir } = await launchWithMarkdown(
      captureStderrFor,
      '# Start\n\nSeed document.\n',
    );
    await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    const editor = editorBody(page);
    const sidebarButton = page
      .getByTestId('sidebar-toolbar')
      .getByRole('button', { name: /^New file\b/ });
    await editor.getByText('Seed document.').click();
    await expect(editor).toBeFocused();
    await expect(sidebarButton).toBeEnabled();

    const focusMove = await sidebarButton.evaluateHandle((button) => {
      const originalEditor = document.activeElement;
      const panel = () => document.querySelector('[data-slot="server-restart-recovery"]');
      let movedDuringRecovery = false;
      const observer = new MutationObserver(() => {
        if (!panel()) return;
        button.focus();
        movedDuringRecovery = document.activeElement === button;
        observer.disconnect();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return {
        recoveredAfterFocusMoved: () =>
          movedDuringRecovery && !originalEditor?.isConnected && !panel(),
        stopObserving: () => observer.disconnect(),
      };
    });
    try {
      await expect(editor).toBeFocused();
      expect(await page.evaluate(() => window.okDesktop?.restartServer())).toMatchObject({
        ok: true,
      });
      await page.waitForFunction(
        ({ recoveredAfterFocusMoved }) => recoveredAfterFocusMoved(),
        focusMove,
        { timeout: 60_000 },
      );
      await expect(editor).toContainText('Seed document.');
      expect(
        await sidebarButton.evaluate((button) => document.activeElement === button),
        'the recovered editor leaves focus on the sidebar button',
      ).toBe(true);
    } finally {
      await focusMove.evaluate(({ stopObserving }) => stopObserving());
      await focusMove.dispose();
    }
  });

  test('a restart leaves the outer editor alone when an inline editor held focus', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, projectDir: brainDir } = await launchWithMarkdown(
      captureStderrFor,
      '# Start\n\n<Steps>\n\n<Step>\n\nOriginal step body.\n\n</Step>\n\n</Steps>\n',
    );
    await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    const outerEditor = editorBody(page);
    const inlineEditor = outerEditor.locator('.raw-mdx-fallback-cm .cm-content');
    await inlineEditor.click().catch(async (error: unknown) => {
      const state = await page.evaluate(async () => ({
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        unconvertedComponents: document.querySelectorAll('.jsx-component-wrapper').length,
        rawFallbacks: document.querySelectorAll('.raw-mdx-fallback-cm').length,
        animationFrameFired: await new Promise<boolean>((resolve) => {
          const missed = setTimeout(() => resolve(false), 1_000);
          requestAnimationFrame(() => {
            clearTimeout(missed);
            resolve(true);
          });
        }),
      }));
      throw new Error(`the inline editor never appeared: ${JSON.stringify(state)}`, {
        cause: error,
      });
    });
    await expect(inlineEditor).toBeFocused();
    const originalEditor = await outerEditor.elementHandle();
    expect(await page.evaluate(() => window.okDesktop?.restartServer())).toMatchObject({
      ok: true,
    });
    await page.waitForFunction((node) => !node.isConnected, originalEditor, { timeout: 60_000 });
    await expect(inlineEditor).toContainText('Original step body.');

    const nextKey = await outerEditor.evaluateHandle((editor) => {
      const result = { trusted: false, reachedOuterEditor: false };
      window.addEventListener(
        'keydown',
        (event) => {
          result.trusted = event.isTrusted && event.key === '8';
          result.reachedOuterEditor = event.target === editor;
        },
        { capture: true, once: true },
      );
      return result;
    });
    await page.keyboard.press('8');
    expect(await nextKey.jsonValue()).toEqual({ trusted: true, reachedOuterEditor: false });
    await expect(outerEditor.getByRole('heading', { level: 1 })).toHaveText('Start');
  });

  test('a focused Markdown source editor accepts the next key after its local brain server restarts', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, projectDir: brainDir } = await launchWithMarkdown(
      captureStderrFor,
      '# Start\n\nSeed document.\n',
    );
    const { origin } = await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    const sourceEditor = page.locator('.source-editor .cm-content[contenteditable="true"]');
    await sourceEditor.getByText('Seed document.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('7');
    await expect.poll(() => readServedDocument(origin, 'start')).toContain('Seed document.7');
    const originalEditor = await sourceEditor.elementHandle();
    await expect(sourceEditor).toBeFocused();

    expect(await page.evaluate(() => window.okDesktop?.restartServer())).toMatchObject({
      ok: true,
    });
    await page.waitForFunction((node) => !node.isConnected, originalEditor, { timeout: 60_000 });
    await expect(sourceEditor).toContainText('Seed document.7');

    const restoredFocus = await sourceEditor.evaluate(
      (element) => element === document.activeElement,
    );
    await page.keyboard.press('8');
    expect(
      restoredFocus,
      'the recovered source editor held focus before the next window keystroke',
    ).toBe(true);
    await expect(sourceEditor).toContainText('8');
    await expect.poll(() => readServedDocument(origin, 'start')).toContain('8');
  });
});
