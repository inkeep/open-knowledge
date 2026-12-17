import { randomUUID } from 'node:crypto';
import { copyFileSync, rmSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '_fixtures');

interface Case {
  form: string;
  name: string;
  fixture?: string;
  seed: (asset: string) => string;
}

const CASES: readonly Case[] = [
  {
    form: 'a GitHub alert',
    name: 'Callout',
    seed: () => '> [!TIP]\n> Save your work before you deploy.\n',
  },
  {
    form: 'a Markdown image',
    name: 'Image',
    fixture: 'real-shot.png',
    seed: (asset) => `![Diagram](./${asset})\n`,
  },
  {
    form: 'an image wiki embed',
    name: 'Image',
    fixture: 'real-shot.png',
    seed: (asset) => `![[${asset}]]\n`,
  },
  {
    form: 'a video wiki embed',
    name: 'Video',
    fixture: 'real-video.mp4',
    seed: (asset) => `![[${asset}]]\n`,
  },
  {
    form: 'an audio wiki embed',
    name: 'Audio',
    fixture: 'real-sound.mp3',
    seed: (asset) => `![[${asset}]]\n`,
  },
  {
    form: 'a file wiki embed',
    name: 'File',
    fixture: 'real-archive.zip',
    seed: (asset) => `![[${asset}]]\n`,
  },
  {
    form: 'a details element',
    name: 'Accordion',
    seed: () => '<details>\n<summary>Setup</summary>\n\nInstall the CLI.\n\n</details>\n',
  },
  { form: 'dollar math', name: 'Math', seed: () => '$$\nE = mc^2\n$$\n' },
  { form: 'a math fence', name: 'Math', seed: () => '```math\nE = mc^2\n```\n' },
];

for (const { form, name, fixture, seed } of CASES) {
  test(`a block written as ${form} is named ${name}`, async ({ page, api, workerServer }) => {
    const id = randomUUID().slice(0, 8);
    const documentPath = `markdown-form-name-${id}`;
    const asset = fixture === undefined ? '' : `markdown-form-${id}${extname(fixture)}`;
    if (fixture !== undefined) {
      copyFileSync(join(FIXTURES_DIR, fixture), join(workerServer.contentDir, asset));
    }
    try {
      await api.createPage(`${documentPath}.md`);
      await api.testReset(documentPath);
      await api.replaceDoc(documentPath, seed(asset));
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);

      const block = page.locator('.jsx-component-wrapper').first();
      await expect(block).toBeVisible();
      await block.hover();
      const properties = block.getByRole('button', { name: `${name} properties`, exact: true });
      await expect(properties).toBeVisible();
      await expect(
        block.getByRole('button', { name: `Delete ${name}`, exact: true }),
      ).toBeVisible();

      await properties.click();
      const popover = page.locator('[data-slot="popover-content"]');
      await expect(popover.getByText(`${name} Properties`, { exact: true })).toBeVisible();
    } finally {
      if (fixture !== undefined) rmSync(join(workerServer.contentDir, asset), { force: true });
    }
  });
}
