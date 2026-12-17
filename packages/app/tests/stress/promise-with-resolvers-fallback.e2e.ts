import { expectDocumentOpen, test } from './_helpers';

test('a document opens in a browser that lacks Promise.withResolvers', async ({ page, api }) => {
  const documentPath = `no-with-resolvers-${Date.now().toString(36)}`;
  await api.seedDocs([{ name: documentPath, markdown: `# ${documentPath}\n\nBody text.\n` }]);
  await page.addInitScript(() => {
    Reflect.deleteProperty(Promise, 'withResolvers');
  });

  await page.goto(`/#/${documentPath}.md`);

  await expectDocumentOpen(page, documentPath);
});
