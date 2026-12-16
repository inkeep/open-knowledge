import { uploadRefusal } from '@inkeep/openknowledge-core/uploads';
import { i18n } from '@lingui/core';
import { beforeAll, expect, test } from 'vitest';
import { uploadRefusalCopy } from './upload-refusal-copy.ts';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

test('a refused file whose name carries a bidi override is shown with the override escaped', () => {
  const copy = uploadRefusalCopy(
    uploadRefusal({ cause: 'too-large', fileName: 'invoice\u202Egnp.exe', limitBytes: 1024 }),
  );

  expect(copy.title).toContain('invoice\\u202egnp.exe');
  expect(copy.title).not.toContain('\u202E');
});

test('the file a case clash names is shown with its control characters escaped', () => {
  const copy = uploadRefusalCopy(
    uploadRefusal({ cause: 'case-clash', fileName: 'photo.png', clashesWith: 'Photo\u0085.png' }),
  );

  expect(copy.title).toContain('Photo\\u0085.png');
  expect(copy.title).not.toContain('\u0085');
});

test('a refused import explains which path component to rename', () => {
  const copy = uploadRefusalCopy(
    uploadRefusal({ cause: 'name', fileName: 'aux/plan.md', nameReason: 'invalid-name' }),
  );
  expect(copy.title).toContain('Windows reserves “aux”');
});
