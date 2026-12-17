import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  expect,
  landingMarkCount,
  test,
  waitForActiveProviderSynced,
  waitForLandingSettled,
} from './_helpers';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const EXTERNAL_ADDRESS = 'https://property-link.example/page';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function shownEditor(page: Page): Locator {
  return page.locator('.ProseMirror:not(.composer-prosemirror):visible');
}

function shownHeading(page: Page, name: string): Locator {
  return shownEditor(page).getByRole('heading', { name });
}

async function waitForPageSynced(page: Page, documentPath: string): Promise<void> {
  await page.waitForFunction((name) => {
    const provider = window.__activeProvider;
    return provider?.configuration.name === name && provider.isSynced;
  }, `${documentPath}.md`);
}

async function clickAndLand(page: Page, link: Locator): Promise<void> {
  const since = await landingMarkCount(page);
  await link.click();
  await waitForLandingSettled(page, { since });
}

for (const { place, folder, up } of [
  { place: 'at the brain root', folder: '', up: './' },
  { place: 'in a folder', folder: 'property-notes/', up: '../' },
]) {
  test(`property links on a page ${place} open their targets in the app`, async ({
    page,
    api,
    context,
    workerServer,
  }) => {
    test.setTimeout(180_000);
    const id = randomUUID().slice(0, 8);
    const home = `${folder}property-home-${id}`;
    const sibling = `sibling-${id}`;
    const missing = `missing-${id}`;
    const studio = `Studio ${id} Blue`;
    const encodedStudio = encodeURIComponent(studio);
    const files = `property-files-${id}`;
    await context.route(EXTERNAL_ADDRESS, (route) =>
      route.fulfill({ contentType: 'text/html', body: 'External page' }),
    );

    const unchanged = [
      { name: 'Scheme', href: 'unlisted-scheme://open' },
      { name: 'Host', href: '//property-link.example/page' },
      { name: 'Outside', href: `${'../'.repeat(3)}outside.md` },
    ];
    const filler = (text: string) => Array.from({ length: 60 }, (_, at) => `${text} ${at}`);
    await api.seedDocs([
      {
        name: `${studio}/Board`,
        markdown: ['# Board', ...filler('Line'), '## Details', 'Board end', ''].join('\n\n'),
      },
      { name: `${folder}${sibling}`, markdown: 'Beside the home page\n' },
      ...(folder === '' ? [] : [{ name: sibling, markdown: 'Same name at the brain root\n' }]),
      { name: `elsewhere-${id}/${missing}`, markdown: 'Same name in another folder\n' },
      {
        name: home,
        markdown: [
          '---',
          `text: 'see [Sibling](./${sibling}.md) today'`,
          `list: ['[Listed](./${sibling}.md)']`,
          'object:',
          `  inner: '[Nested](./${sibling}.md)'`,
          `rooted: '[Rooted](/${encodedStudio}/Board.md)'`,
          `heading: '[Heading](${up}${encodedStudio}/Board.md#details)'`,
          "here: '[Here](#below)'",
          `missing: '[Missing](${up}${missing}.md)'`,
          `file: '[File](${up}${files}/dot.png)'`,
          `external: '[External](${EXTERNAL_ADDRESS})'`,
          ...unchanged.map(({ name, href }) => `${name.toLowerCase()}: '[${name}](${href})'`),
          '---',
          ['', ...filler('Home'), '## Below', 'Home end', ''].join('\n\n'),
        ].join('\n'),
      },
    ]);
    const filesFolder = join(workerServer.contentDir, files);
    ownedContentFolders.push(filesFolder);
    mkdirSync(filesFolder);
    writeFileSync(join(filesFolder, 'dot.png'), PNG);

    const openedTabs: Page[] = [];
    context.on('page', (tab) => openedTabs.push(tab));
    const values = page.getByTestId('property-inline-links');
    const link = (name: string) => values.getByRole('link', { name, exact: true });
    const openHome = async () => {
      await page.goto(`/#/${home}.md`);
      await waitForActiveProviderSynced(page);
    };
    const address = (route: string) => `${workerServer.baseURL}/#/${route}`;
    const siblingAddress = address(`${folder}${sibling}.md`);

    const showsPage = async (documentPath: string, text: string) => {
      await waitForPageSynced(page, documentPath);
      await expect(shownEditor(page)).toContainText(text);
    };
    for (const { name, opens, shows } of [
      ...['Sibling', 'Listed', 'Nested'].map((label) => ({
        name: label,
        opens: siblingAddress,
        shows: () => showsPage(`${folder}${sibling}`, 'Beside the home page'),
      })),
      {
        name: 'Rooted',
        opens: address(`${encodedStudio}/Board.md`),
        shows: async () => {
          await waitForPageSynced(page, `${studio}/Board`);
          await expect(shownHeading(page, 'Board')).toBeInViewport();
        },
      },
      {
        name: 'Heading',
        opens: address(`${encodedStudio}/Board.md#details`),
        shows: async () => {
          await waitForPageSynced(page, `${studio}/Board`);
          await expect(shownHeading(page, 'Details')).toBeInViewport();
        },
      },
      {
        name: 'Here',
        opens: address(`${home}.md#below`),
        shows: () => expect(shownHeading(page, 'Below')).toBeInViewport(),
      },
      {
        name: 'File',
        opens: address(`__asset__/${files}/dot.png`),
        shows: () => expect(page.getByRole('img', { name: 'dot.png', exact: true })).toBeVisible(),
      },
    ]) {
      await test.step(name, async () => {
        await openHome();
        await link(name).click();
        await expect(page).toHaveURL(opens);
        await shows();
      });
    }

    await openHome();
    await test.step('a missing page named like a page in another folder', async () => {
      await link('Missing').click();
      await expect(page.getByText('Page not found', { exact: true })).toBeVisible();
      await expect(page).toHaveURL(address(`${home}.md`));
      await expect(shownEditor(page)).toContainText('Home end');
      await link('Missing').click({ button: 'middle' });
      await expect(page).toHaveURL(address(`${home}.md`));
    });
    await test.step('the same section twice', async () => {
      await clickAndLand(page, link('Here'));
      await expect(shownHeading(page, 'Below')).toBeInViewport();
      await link('Here').scrollIntoViewIfNeeded();
      await expect(shownHeading(page, 'Below')).not.toBeInViewport();
      await clickAndLand(page, link('Here'));
      await expect(shownHeading(page, 'Below')).toBeInViewport();
    });
    await openHome();
    for (const [gesture, click] of [
      ['modified click', { modifiers: ['ControlOrMeta'] }],
      ['middle click', { button: 'middle' }],
    ] as const) {
      await test.step(gesture, async () => {
        const opened = context.waitForEvent('page');
        await link('Sibling').click(click);
        const tab = await opened;
        await expect(tab).toHaveURL(siblingAddress);
        await waitForPageSynced(tab, `${folder}${sibling}`);
        await expect(shownEditor(tab)).toContainText('Beside the home page');
      });
    }
    await test.step('external', async () => {
      const opened = context.waitForEvent('page');
      await link('External').click();
      const tab = await opened;
      await expect(tab).toHaveURL(EXTERNAL_ADDRESS);
      await expect(tab.locator('body')).toHaveText('External page');
    });
    for (const { name, href } of unchanged) {
      await expect(link(name)).toHaveAttribute('href', href);
      await expect(link(name)).toHaveAttribute('target', '_blank');
    }
    await expect(page).toHaveURL(address(`${home}.md`));
    expect(openedTabs.map((tab) => tab.url())).toEqual([
      siblingAddress,
      siblingAddress,
      EXTERNAL_ADDRESS,
    ]);
  });
}
