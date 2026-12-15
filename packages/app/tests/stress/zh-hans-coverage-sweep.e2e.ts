import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, isBrainMutationResponse, test } from './_helpers';

test.use({ locale: 'en-US' });

const NEVER_TRANSLATED = [
  'GitHub Enterprise Server',
  'OpenKnowledge Desktop',
  'Visual Studio Code',
  'ChatGPT Desktop',
  'GitHub Copilot',
  'Claude Desktop',
  'Open Knowledge',
  'OpenKnowledge',
  'Google Chrome',
  'Claude Agent',
  'OpenClaw CLI',
  'Claude Code',
  'Claude CLI',
  'CodeMirror',
  'Codex CLI',
  'LM Studio',
  'Antigravity',
  'OpenCode',
  'Windsurf',
  'Markdown',
  'Node.js',
  'Mermaid',
  'skills.sh',
  'DevOps',
  'Pi CLI',
  'OpenAI',
  'Hermes',
  'Cursor',
  'TipTap',
  'base16',
  'Claude',
  'GitHub',
  'Cline',
  'Codex',
  'KaTeX',
  'React',
];

type Sweep = { latin: string[]; visitedNodes: number; hanNodes: number };

async function sweepChrome(page: Page): Promise<Sweep> {
  return page.evaluate(
    ({ exempt }) => {
      const SKIP =
        'bdi, [dir="auto"], code, pre, kbd, samp, [data-slot$="-shortcut"], .ProseMirror, .cm-editor, script, style';
      const latin = new Set<string>();
      let visitedNodes = 0;
      let hanNodes = 0;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);

      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || parent.closest(SKIP)) continue;
        if (!parent.checkVisibility?.({ checkOpacity: false, checkVisibilityCSS: true })) continue;

        const raw = (node.textContent ?? '').trim();
        if (!raw) continue;
        visitedNodes++;
        if (/[一-鿿]/.test(raw)) hanNodes++;

        let text = raw;
        for (const term of exempt) text = text.split(term).join(' ');
        for (const match of text.matchAll(/[A-Za-z]+(?:\s+[A-Za-z]+)+/g)) {
          latin.add(match[0].trim());
        }
      }
      return { latin: [...latin], visitedNodes, hanNodes };
    },
    { exempt: NEVER_TRANSLATED },
  );
}

test.describe('zh-Hans coverage sweep', () => {
  test.describe(() => {
    test.use({ locale: 'zh-CN' });

    test('the settings chrome renders no stray English prose', async ({ page, api }) => {
      const id = randomUUID();
      const fileName = `Meeting Notes-${id}.md`;
      const parentFolder = `Archive Shelf-${id}`;
      const deletedFolder = `Draft Folder-${id}`;
      await api.seedDocs([
        { name: `${parentFolder}/${fileName}`, markdown: '# Meeting notes\n' },
        { name: `${deletedFolder}/draft.md`, markdown: '# Draft\n' },
      ]);
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans', { timeout: 15_000 });

      const tree = page.locator('[data-slot="sidebar-container"]');
      await tree.getByRole('treeitem', { name: parentFolder, exact: true }).press('ArrowRight');
      for (const name of [fileName, deletedFolder]) {
        await tree.getByRole('treeitem', { name, exact: true }).click({ button: 'right' });
        await page.getByRole('menuitem', { name: '将 1 个项目移到废纸篓', exact: true }).click();
        const deleted = page.waitForResponse(isBrainMutationResponse('delete-path'));
        await page
          .getByRole('alertdialog')
          .getByRole('button', { name: '移到废纸篓', exact: true })
          .click();
        expect((await deleted).status()).toBe(200);
      }

      await page.getByTestId('header-settings-button').click();
      const settings = page.getByRole('dialog', { name: '大脑设置', exact: true });
      await expect(settings).toBeVisible({ timeout: 15_000 });
      const trash = settings.getByRole('table', { name: '废纸篓' });
      const fileRow = trash.getByRole('row').filter({ hasText: fileName });
      await expect(fileRow).toContainText(`来自 ${parentFolder}/`);
      await expect(trash.getByText(deletedFolder, { exact: true })).toBeVisible();

      const sweep = await sweepChrome(page);
      expect(sweep.hanNodes).toBeGreaterThan(0);
      expect(sweep.latin).toEqual([]);
    });

    test('the app shell and command palette render no stray English prose', async ({ page }) => {
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans', { timeout: 15_000 });
      await expect(
        page
          .getByTestId('create-view')
          .getByRole('heading', { name: /^你想(?:在 .+ 中)?创建什么？$/ }),
      ).toBeVisible();

      const shell = await sweepChrome(page);
      expect(shell.hanNodes).toBeGreaterThan(5);
      expect(shell.latin).toEqual([]);

      await page.keyboard.press('ControlOrMeta+k');
      await expect(page.locator('[cmdk-root]')).toBeVisible({ timeout: 10_000 });

      const palette = await sweepChrome(page);
      expect(palette.hanNodes).toBeGreaterThan(shell.hanNodes);
      expect(palette.latin).toEqual([]);
    });
  });

  test('the same sweep finds English prose when the locale is English', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('header-settings-button').click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const sweep = await sweepChrome(page);
    expect(sweep.hanNodes).toBe(0);
    expect(sweep.latin).toContain('Files and links');
  });
});
