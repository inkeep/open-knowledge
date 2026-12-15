import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AUDIO_EXTENSIONS,
  FILE_ATTACHMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
import { describe, expect, test } from 'vitest';
import { pickInsertShape } from './index.ts';

const BLOCK_SHAPES: Record<string, ReturnType<typeof pickInsertShape>['kind']> = {
  'Wiki link': 'wiki-link',
  Image: 'jsx-img',
  Video: 'jsx-video',
  Audio: 'jsx-audio',
  'File attachment': 'jsx-file',
  'Markdown link': 'markdown-link',
};

function fileTypesSection(): string {
  const page = readFileSync(
    fileURLToPath(
      new URL('../../../../../docs/content/features/assets-and-embeds.mdx', import.meta.url),
    ),
    'utf8',
  );
  const start = page.indexOf('\n### File types\n');
  if (start === -1) return '';
  const end = page.indexOf('\n## ', start + 1);
  return page.slice(start, end === -1 ? undefined : end);
}

const ROWS = fileTypesSection()
  .split('\n')
  .filter((line) => /^\| [A-Z]/.test(line) && !line.startsWith('| Becomes |'))
  .map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return {
      becomes: cells[1] ?? '',
      extensions: [...(cells[2] ?? '').matchAll(/`\.([^`]+)`/g)].map((match) => match[1] ?? ''),
    };
  });

describe('the File types table on the assets page', () => {
  test('has one row for each block a dropped file can become', () => {
    expect(ROWS.map((row) => row.becomes).sort()).toEqual(Object.keys(BLOCK_SHAPES).sort());
  });

  test.each(ROWS)(
    'every extension the $becomes row lists becomes that block',
    ({ becomes, extensions }) => {
      expect(extensions.length).toBeGreaterThan(0);
      for (const extension of extensions) {
        expect({ extension, becomes: pickInsertShape(`dropped.${extension}`).kind }).toEqual({
          extension,
          becomes: BLOCK_SHAPES[becomes],
        });
      }
    },
  );

  test('lists every extension that has a block of its own', () => {
    const listed = new Set(ROWS.flatMap((row) => row.extensions));
    const owned = [
      ...IMAGE_EXTENSIONS,
      ...VIDEO_EXTENSIONS,
      ...AUDIO_EXTENSIONS,
      ...FILE_ATTACHMENT_EXTENSIONS,
    ];
    expect(owned.filter((extension) => !listed.has(extension))).toEqual([]);
  });
});
