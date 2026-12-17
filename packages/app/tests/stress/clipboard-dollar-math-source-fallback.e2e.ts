import { randomUUID } from 'node:crypto';
import {
  expect,
  simulateCopyAndRead,
  test,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

async function getYText(page: import('@playwright/test').Page): Promise<string> {
  return page.evaluate(() => {
    const provider = window.__activeProvider;
    return provider?.document?.getText('source')?.toString() ?? '';
  });
}

test.describe('block-math source-fallback — dollar / fence authored forms on text/html', () => {
  let documentPath: string;

  test.beforeEach(async ({ page, api }) => {
    documentPath = `test-dollarmath-${randomUUID().slice(0, 8)}`;
    await api.createPage(`${documentPath}.md`);
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  });

  test('$$…$$-authored block math (DollarMath) emits readable LaTeX source, not a KaTeX clone', async ({
    page,
    api,
  }) => {
    const formula = 'E = mc^2';
    await api.replaceDoc(documentPath, `$$\n${formula}\n$$\n\nSurrounding prose.\n`);
    await expect(async () => {
      expect(await getYText(page)).toContain(formula);
    }).toPass({ timeout: 5_000 });
    await page.click('.ProseMirror:not(.composer-prosemirror)');

    const captured = await simulateCopyAndRead(page, 'wysiwyg');

    expect(captured.html).toMatch(/<pre class="mdx-component"[ >]/);
    expect(captured.html).toContain('<code>');
    expect(captured.html).toContain(`$$\n${formula}\n$$`);
    expect(captured.html).not.toContain('class="katex"');
  });

  test('```math-authored block math (MathFence) emits the same dollar source form', async ({
    page,
    api,
  }) => {
    const formula = 'a^2 + b^2 = c^2';
    await api.replaceDoc(documentPath, `\`\`\`math\n${formula}\n\`\`\`\n\nSurrounding prose.\n`);
    await expect(async () => {
      expect(await getYText(page)).toContain(formula);
    }).toPass({ timeout: 5_000 });
    await page.click('.ProseMirror:not(.composer-prosemirror)');

    const captured = await simulateCopyAndRead(page, 'wysiwyg');

    expect(captured.html).toMatch(/<pre class="mdx-component"[ >]/);
    expect(captured.html).toContain('<code>');
    expect(captured.html).toContain(`$$\n${formula}\n$$`);
    expect(captured.html).not.toContain('class="katex"');
  });
});
