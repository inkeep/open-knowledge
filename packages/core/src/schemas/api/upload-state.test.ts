import { describe, expect, test } from 'vitest';
import {
  listedUploadState,
  publishedNameReason,
  publishedUploadState,
  withPublishedNameReason,
} from './upload-state.ts';

describe('the upload state a stored upload publishes', () => {
  test.each([
    ['uploading', 'uploading'],
    ['unfinished', 'incomplete'],
    ['complete', 'complete'],
    ['discarded', 'discarded'],
  ] as const)('an upload stored as %s is published as %s', (stored, published) => {
    expect(publishedUploadState(stored)).toBe(published);
  });
});

describe('reading a listed upload state', () => {
  test.each([
    ['uploading', 'uploading'],
    ['incomplete', 'incomplete'],
    ['unfinished', 'incomplete'],
    ['paused', 'uploading'],
  ] as const)('reads %s as %s', (listed, read) => {
    expect(listedUploadState(listed)).toBe(read);
  });

  test('an entry with no upload state reads as none', () => {
    expect(listedUploadState(undefined)).toBeUndefined();
  });
});

describe('the name refusal reason a refused upload publishes', () => {
  test.each([
    ['reserved-path', 'reserved_path'],
    ['secret-path', 'secret_path'],
    ['ignored-path', 'ignored_path'],
    ['invalid-name', 'invalid_name'],
    ['case-clash', 'case_clash'],
    ['name-taken', 'name_taken'],
    ['collision-exhausted', 'collision_exhausted'],
    ['reserved-name', 'reserved_device_name'],
    ['trailing-space', 'trailing_space'],
  ] as const)('a refusal for %s is published as %s', (internal, published) => {
    expect(publishedNameReason(internal)).toBe(published);
    expect(withPublishedNameReason({ type: 'refused', nameReason: internal })).toEqual({
      type: 'refused',
      nameReason: published,
    });
  });

  test('a refusal for too-large, which has no published reason, publishes none', () => {
    expect(publishedNameReason('too-large')).toBeUndefined();
    expect(withPublishedNameReason({ type: 'refused', nameReason: 'too-large' })).toEqual({
      type: 'refused',
    });
  });
});
