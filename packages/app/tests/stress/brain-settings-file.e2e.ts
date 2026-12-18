import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from './_helpers';
import { resetWorkerConfig } from './_helpers/worker-config.ts';

test.afterEach(async ({ workerServer }) => resetWorkerConfig(workerServer, 'project'));

test('Brain settings follows a folder file through a blocked group, invalid YAML and repair', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([{ name: 'settings-repair', markdown: '# Settings repair' }]);
  const directory = join(workerServer.contentDir, '.openknowledge');
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'config.yml');
  await writeFile(file, 'validation:\n  links: on\n');
  await page.goto('/#/settings-repair.md');
  await page.getByTestId('header-settings-button').click();
  const panel = page.getByRole('dialog', { name: 'Brain settings' });
  const links = panel.getByRole('combobox', { name: 'Broken internal links' });
  const location = panel.getByRole('combobox', { name: 'Location' });
  const notice = panel.getByText("This brain's settings file can't be read", { exact: true });
  await expect(links).toHaveText('Show');
  await expect(location).toBeEnabled();
  await writeFile(file, 'shared: &shared { links: off }\nvalidation: *shared\n');
  const level = panel.getByRole('group', { name: 'Broken internal links' });
  await expect(level).toHaveAccessibleDescription(/Don't show.*fix line 2, column 1/);
  await expect(links).toHaveCount(0);
  await expect(location).toBeEnabled();
  const broken = 'validation:\n  links: on\n  links: off\n';
  await writeFile(file, broken);
  await expect(notice).toBeVisible();
  await expect(panel.getByText(/Fix line 3, column 3/)).toContainText('.openknowledge/config.yml');
  await expect(level).toHaveAccessibleDescription(/^Default \(Show\)/);
  await expect(panel.getByRole('group', { name: 'Location' })).toHaveAccessibleDescription(
    /^Default \(Folder named after the file\)/,
  );
  await expect(panel.getByRole('button', { name: 'Edit folder' })).toHaveCount(0);
  await expect(location).toHaveCount(0);
  await expect(links).toHaveCount(0);
  expect(await readFile(file, 'utf8')).toBe(broken);
  await writeFile(file, 'validation:\n  links: off\ncontent:\n  attachmentFolderPath: /\n');
  await expect(links).toHaveText("Don't show");
  await expect(location).toHaveText('Content root');
  await expect(notice).toHaveCount(0);
  await links.click();
  await page.getByRole('option', { name: 'Show', exact: true }).click();
  await expect.poll(() => readFile(file, 'utf8')).toContain('links: on');
});
