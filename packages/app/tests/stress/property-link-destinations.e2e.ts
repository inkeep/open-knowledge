import { randomUUID } from 'node:crypto';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

test('a property link keeps its whole destination and opens its page', async ({ page, api }) => {
  const id = randomUUID().slice(0, 8);
  const home = `property-links-${id}`;
  const studio = `Studio ${id} (Blue)`;
  const shelf = `Shelf ${id} (Part (A))`;
  const odd = `Odd ${id} )`;
  const plain = `Studio ${id} Blue`;
  const folders = [studio, shelf, odd, plain];
  const body = (folder: string) => `Board inside ${folder}`;
  const spaced = (folder: string) => `./${folder}/Board.md`;
  const encoded = (folder: string) => spaced(folder).replaceAll(' ', '%20');
  const textLinks = [
    { label: 'Balanced', folder: studio, written: encoded(studio), href: encoded(studio) },
    { label: 'Nested', folder: shelf, written: encoded(shelf), href: encoded(shelf) },
    {
      label: 'Escaped',
      folder: odd,
      written: encoded(odd).replace(')', String.raw`\)`),
      href: encoded(odd),
    },
    { label: 'Angle', folder: studio, written: `<${spaced(studio)}>`, href: spaced(studio) },
    { label: 'Titled', folder: plain, written: `${encoded(plain)} "notes"`, href: encoded(plain) },
    { label: 'Spaced', folder: plain, written: spaced(plain), href: spaced(plain) },
    { label: 'Padded', folder: plain, written: ` ${spaced(plain)} `, href: spaced(plain) },
    { label: 'Plain', folder: plain, written: encoded(plain), href: encoded(plain) },
    { label: 'Backslash\\', folder: studio, written: encoded(studio), href: encoded(studio) },
  ];
  const listLink = {
    label: 'In a list',
    folder: studio,
    written: encoded(studio),
    href: encoded(studio),
  };
  const value = ({ label, written }: typeof listLink) => `'see [${label}](${written}) today'`;
  await api.seedDocs([
    ...folders.map((folder) => ({
      name: `${folder}/Board`,
      markdown: `${body(folder)}\n`,
    })),
    {
      name: home,
      markdown: [
        '---',
        ...textLinks.map(
          (link) => `${link.label.replace(/\W/g, '').toLowerCase()}: ${value(link)}`,
        ),
        `list: [${value(listLink)}]`,
        '---',
        '',
        'Home body.',
        '',
      ].join('\n'),
    },
  ]);
  await page.goto(`/#/${home}.md`);
  await waitForActiveProviderSynced(page);

  const links = [...textLinks, listLink];
  const values = page.getByTestId('property-inline-links');
  await expect
    .poll(() =>
      values.evaluateAll((nodes) =>
        nodes.map((node) => ({
          text: node.textContent,
          title: node.querySelector('a')?.getAttribute('title'),
        })),
      ),
    )
    .toEqual(links.map(({ label, href }) => ({ text: `see ${label} today`, title: href })));

  for (const folder of folders) {
    await expect
      .poll(async () =>
        (
          await page.request.get(encoded(folder), {
            headers: { 'openknowledge-connection-type': 'browser' },
          })
        ).text(),
      )
      .toContain(body(folder));
  }
  for (const { label, folder } of links) {
    await page.goto(`/#/${home}.md`);
    await values.getByRole('link', { name: label, exact: true }).click();
    await page.waitForFunction((name) => {
      const provider = window.__activeProvider;
      return provider?.configuration.name === name && provider.isSynced;
    }, `${folder}/Board.md`);
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror):visible')).toContainText(
      body(folder),
    );
  }
});
