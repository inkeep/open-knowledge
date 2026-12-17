import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { diffSchema } from '../rendered-diff/diff-extensions';

const workerSchema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });

describe('worker and rendered editor schema parity', () => {
  test('all schema-bearing node and mark specifications agree', () => {
    for (const kind of ['nodes', 'marks'] as const) {
      expect(Object.keys(workerSchema[kind]).sort()).toEqual(Object.keys(diffSchema[kind]).sort());
      for (const name of Object.keys(workerSchema[kind])) {
        const workerSpec = workerSchema[kind][name].spec;
        const renderSpec = diffSchema[kind][name].spec;
        for (const key of [
          'attrs',
          'content',
          'marks',
          'group',
          'inline',
          'atom',
          'isolating',
          'defining',
          'code',
          'excludes',
          'inclusive',
          'spanning',
        ]) {
          expect(workerSpec[key], `${kind}.${name}.${key}`).toEqual(renderSpec[key]);
        }
      }
    }
  });
  test.each([
    '# Heading\n\n- [x] Task\n  - nested\n\n1. ordered',
    '| A | B |\n| - | - |\n| **bold** | [link](https://example.invalid) |',
    '![alt](image.png "title") and **![marked](image.png)**',
    '<Callout title="Hello">\n\nBody\n\n</Callout>\n\ntext <Badge>inline</Badge>',
    'text $x^2$ and @person #tag [[page]] ![[embed]]',
    '<!-- comment -->\n\n`code` **bold** _emphasis_ ~~strike~~ \\*literal',
    '```ts\nconst n = 1\n```\n\n<div unknown={value} />',
    '[ref][id]\n\n[id]: https://example.invalid\n\nFootnote[^a]\n\n[^a]: note',
  ])('preserves document JSON and positions for %s', (body) => {
    const parsed = workerSchema.nodeFromJSON(markdown.parseWithFallback(body));
    const hydrated = diffSchema.nodeFromJSON(structuredClone(parsed.toJSON()));
    hydrated.check();
    expect(JSON.stringify(hydrated.toJSON())).toBe(JSON.stringify(parsed.toJSON()));
    expect(hydrated.nodeSize).toBe(parsed.nodeSize);
  });
});
