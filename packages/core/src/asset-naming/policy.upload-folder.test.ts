import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { resolveUploadFolder, resolveUploadPlacement } from './policy.ts';

const parentDocName = 'notes/trips/report.md';

describe('a named upload folder', () => {
  test.each([
    ['notes/', 'notes'],
    ['notes/deep/', 'notes/deep'],
    ['notes', 'notes'],
    ['/', undefined],
    ['notes//', undefined],
    ['../up/', undefined],
  ])('%s resolves to %s', (dropTargetFolder, folder) => {
    expect(resolveUploadFolder({ parentDocName, dropTargetFolder })).toBe(folder);
  });
});

describe('the attachment folder setting resolves to a folder with no empty segment', () => {
  test.each([
    ['assets/', 'assets'],
    ['assets//', 'assets'],
    ['assets//img/', 'assets/img'],
    ['  assets/  ', 'assets'],
    ['./files/', 'notes/trips/files'],
    ['./files//deep/', 'notes/trips/files/deep'],
    ['assets', 'assets'],
    ['./', 'notes/trips'],
    ['', 'notes/trips/report.assets'],
    ['/', ''],
  ])('the setting %j places an upload in %j', (attachmentFolderPath, folder) => {
    expect(resolveUploadFolder({ parentDocName, attachmentFolderPath })).toBe(folder);
  });

  test.each([
    ['./{{FILENAME}}', undefined],
    ['./{{filename', undefined],
    ['./{{filename}}-{{filename}}', undefined],
    ['assets:v2', 'assets:v2'],
  ])(
    'a stored setting %j resolves to %j: one with an unknown, unclosed or repeated variable refuses the upload',
    (attachmentFolderPath, folder) => {
      expect(resolveUploadFolder({ parentDocName, attachmentFolderPath })).toBe(folder);
    },
  );

  test.each([
    [undefined, 'notes/plan.assets'],
    ['./{{filename}}', 'notes/plan'],
    ['./', 'notes'],
  ])(
    'the setting %j places uploads for a page in %j whichever Markdown extension it carries',
    (attachmentFolderPath, folder) => {
      for (const page of ['notes/plan.md', 'notes/plan.mdx', 'notes/plan.MD']) {
        expect(resolveUploadFolder({ parentDocName: page, attachmentFolderPath }), page).toBe(
          folder,
        );
      }
    },
  );

  test.each([
    ['guides/Next.js', 'guides/Next.js.assets'],
    ['notes/v1.2', 'notes/v1.2.assets'],
    ['logs/Release.log', 'logs/Release.log.assets'],
  ])('under the default setting the dotted page %j places uploads in %j', (page, folder) => {
    expect(resolveUploadFolder({ parentDocName: `${page}.md` })).toBe(folder);
  });

  test.each([
    ['notes/plan', 'notes'],
    ['guides/Next.js', 'guides'],
    ['logs/Release.log', 'logs'],
    ['config.yaml', ''],
  ])(
    'the parent %j is taken as written, with no Markdown extension assumed, so its uploads land beside it in %j',
    (parent, folder) => {
      expect(resolveUploadFolder({ parentDocName: parent })).toBe(folder);
      expect(
        resolveUploadFolder({ parentDocName: parent, attachmentFolderPath: './{{filename}}' }),
      ).toBe(folder);
    },
  );

  test.each([
    ['./{{filename}}', '...md'],
    ['./{{filename}}', 'notes/...md'],
    ['/{{filename}}', 'notes/...md'],
    ['./.{{filename}}', '..md'],
    ['./.{{filename}}', 'notes/..md'],
    ['./{{filename}}', 'notes/a\\...md'],
  ])(
    'the setting %j refuses an upload for the page %j, whose name would place it above the page',
    (attachmentFolderPath, page) => {
      expect(resolveUploadFolder({ parentDocName: page, attachmentFolderPath })).toBeUndefined();
    },
  );

  test.each([
    ['./{{filename}}', 'trail..md', 'trail.'],
    ['./{{filename}}', 'notes/trail..md', 'notes/trail.'],
    ['./.{{filename}}', 'notes/trail.md', 'notes/.trail'],
  ])(
    'the setting %j still places an upload for the page %j in %j',
    (attachmentFolderPath, page, folder) => {
      expect(resolveUploadFolder({ parentDocName: page, attachmentFolderPath })).toBe(folder);
    },
  );

  test('an absolute page path stays absolute, so it cannot pass as a folder inside the project', () => {
    expect(
      resolveUploadFolder({
        parentDocName: '/private/outside/page.md',
        attachmentFolderPath: './',
      }),
    ).toBe('/private/outside');
  });

  test('an import placed by a setting with a trailing slash joins to one slash', async () => {
    const folder = await resolveUploadPlacement({ parentDocName }, async () => 'assets/');
    expect(folder).toBe('assets');
    expect(`${folder}/notes.md`).toBe('assets/notes.md');
  });

  test('any valid setting resolves to a folder whose path joins to a file with one slash', () => {
    const segment = fc.stringMatching(/^[a-z0-9_-]{1,8}$/);
    const slashes = fc.integer({ min: 1, max: 3 }).map((count) => '/'.repeat(count));
    const setting = fc
      .record({
        beside: fc.boolean(),
        parts: fc.array(fc.tuple(segment, slashes), { minLength: 1, maxLength: 4 }),
        trailing: fc.integer({ min: 0, max: 3 }).map((count) => '/'.repeat(count)),
      })
      .map(({ beside, parts, trailing }) => {
        const body = parts.map(([name, gap], index) => (index === 0 ? name : `${gap}${name}`));
        return {
          value: `${beside ? './' : ''}${body.join('')}${trailing}`,
          expected: [...(beside ? ['notes', 'trips'] : []), ...parts.map(([name]) => name)].join(
            '/',
          ),
        };
      });
    fc.assert(
      fc.property(setting, ({ value, expected }) => {
        const folder = resolveUploadFolder({ parentDocName, attachmentFolderPath: value });
        expect(folder).toBe(expected);
        expect(`${folder}/notes.md`).not.toContain('//');
      }),
    );
  });
});
