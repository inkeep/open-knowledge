import { i18n } from '@lingui/core';
import { afterEach, describe, expect, test } from 'vitest';
import { PROBLEM_COPY, tooLargeFileLabel } from './add-to-cloud-copy';

const previous = i18n.locale;

afterEach(() => {
  i18n.activate(previous);
});

describe('tooLargeFileLabel', () => {
  test('names the limit that classified the files, in the reader language', () => {
    i18n.load('bn', {});
    i18n.activate('bn');

    expect(tooLargeFileLabel(20 * 1024 * 1024)).toBe('Files larger than ২০ MiB');
    expect(tooLargeFileLabel(100 * 1024 * 1024)).toBe('Files larger than ১০০ MiB');
  });
});

test('import permission refusals guide access recovery instead of sign-in', () => {
  i18n.load('en', {});
  i18n.activate('en');
  expect(i18n._(PROBLEM_COPY['brain-action-permission'])).toBe(
    'You do not have permission to import into this brain. Ask a brain Owner or Editor for edit access.',
  );
  expect(i18n._(PROBLEM_COPY['brain-action-superseded'])).toBe(
    'Your brain access changed. Ask a brain Owner to check your access before trying again.',
  );
  expect(i18n._(PROBLEM_COPY['brain-action-stale'])).toBe(
    'Brain permissions could not be checked. Try again shortly.',
  );
});
