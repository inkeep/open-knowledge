import { describe, expect, test } from 'vitest';
import {
  readLoadedDocument,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const TEXT_FILES = new Map([
  ['Makefile', 'build:\n\techo [[notes]]\n'],
  ['Dockerfile', 'FROM node:24\nRUN echo # not a heading\n'],
  ['LICENSE', 'MIT License\n\n# Copyright fixture\n'],
  ['.gitignore', 'node_modules/\n*.log\n'],
  ['docker/Dockerfile', 'FROM scratch\n'],
]);

const TEXT_FOLDER = new Map<string, Uint8Array>([
  ['notes.md', utf8('# Notes\n')],
  ['.env', utf8('FIXTURE_SETTING=placeholder\n')],
  ...[...TEXT_FILES].map(([path, text]) => [path, utf8(text)] as const),
]);

describe('extensionless text files on the local host', () => {
  test("an extensionless text document's source is the file's bytes and its fragment stays empty", async () => {
    await withHarnessLocalHost(TEXT_FOLDER, async (probe) => {
      for (const [path, text] of TEXT_FILES) {
        expect(await readLoadedDocument(probe, path), path).toEqual({
          source: text,
          fragmentLength: 0,
        });
      }
    });
  });
});
