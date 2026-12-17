import { expect, test } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { QuarantinedDocumentError } from '../storage/providers.ts';
import { existingPage } from './import.ts';

function applicationReading(readDoc: () => Promise<unknown>, pathForId = () => 'notes/page.md') {
  return {
    docRegistry: {
      resolvePath: () => ({ ok: true, id: 'doc-1', path: 'notes/page.md' }),
      pathForId,
    },
    documentReadService: { readDoc },
  } as unknown as BrainApplication;
}

test('a quarantined page is not offered as an existing page to dedupe against', async () => {
  const application = applicationReading(async () => {
    throw new QuarantinedDocumentError();
  });

  await expect(existingPage(application, 'notes/page.md')).resolves.toBeUndefined();
});

test('another read failure of an existing page is not hidden', async () => {
  const failure = new Error('storage hiccup');
  const application = applicationReading(async () => {
    throw failure;
  });

  await expect(existingPage(application, 'notes/page.md')).rejects.toBe(failure);
});

test('a move during the read invalidates a proposed upload match', async () => {
  let path = 'notes/page.md';
  const application = applicationReading(
    async () => {
      path = 'notes/moved.md';
      return { ok: true, content: '# Page\n', docExt: '.md', lifecycle: null };
    },
    () => path,
  );

  await expect(existingPage(application, 'notes/page.md')).resolves.toBeUndefined();
});

test('a readable existing page is offered with its bytes', async () => {
  const application = applicationReading(async () => ({
    ok: true,
    content: '# Page\n',
    docExt: '.md',
    lifecycle: null,
  }));

  const found = await existingPage(application, 'notes/page.md');

  expect(found).toMatchObject({
    id: 'doc-1',
    path: 'notes/page.md',
    documentPath: 'notes/page.md',
  });
  expect(new TextDecoder().decode(found?.bytes)).toBe('# Page\n');
});
