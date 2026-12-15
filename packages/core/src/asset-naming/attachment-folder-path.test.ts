import { describe, expect, test } from 'vitest';
import {
  attachmentFolderForDocument,
  attachmentFolderPathVariableIssue,
  isValidAttachmentFolderPath,
  normalizeAttachmentFolderPath,
} from './attachment-folder-path.ts';

describe('attachment folder path helpers', () => {
  test.each([
    ['/uploads/{{filename}}/img', null],
    ['/attachments', null],
    ['attachments', null],
    ['uploads/{{filename}}', null],
    ['/{{filename}}/{{filename}}', null],
    ['./{{ date }}', { kind: 'unknown-variable', variables: ['{{ date }}'] }],
    ['./filename}}', { kind: 'unclosed-braces' }],
  ])('attachmentFolderPathVariableIssue(%s)', (value, expected) => {
    expect(attachmentFolderPathVariableIssue(value)).toEqual(expected);
  });

  test('normalizes empty string to the default', () => {
    expect(normalizeAttachmentFolderPath('')).toBe('./{{filename}}.assets');
    expect(isValidAttachmentFolderPath('')).toBe(true);
  });

  test('normalizes whitespace-only to the default', () => {
    expect(normalizeAttachmentFolderPath('   ')).toBe('./{{filename}}.assets');
    expect(isValidAttachmentFolderPath('   ')).toBe(true);
  });

  test('rejects a drive letter', () => {
    expect(isValidAttachmentFolderPath('C:/attachments')).toBe(false);
    expect(isValidAttachmentFolderPath('/C:/attachments')).toBe(false);
    expect(isValidAttachmentFolderPath('./C:/attachments')).toBe(false);
  });

  test('reads a leading slash as the content root, so "/etc/passwd" stays inside the project', () => {
    expect(attachmentFolderForDocument('/etc/passwd', 'docs/guide.md')).toBe('etc/passwd');
  });

  test('places "/attachments" in a folder at the content root', () => {
    expect(attachmentFolderForDocument('/attachments', 'docs/guide.md')).toBe('attachments');
  });
});
