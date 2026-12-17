import { describe, expect, it } from 'vitest';
import { uploadActionOf } from './storage-limit-capability';

describe('the action a picked or dropped file needs', () => {
  it('needs a new page for a Markdown file and an upload for an image', () => {
    expect(uploadActionOf(new File(['# Notes'], 'notes.md'))).toBe('createDocuments');
    expect(uploadActionOf(new File([new Uint8Array(4)], 'photo.png'))).toBe('upload');
  });
});
