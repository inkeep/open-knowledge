import { resolveHeadingMentions } from '@inkeep/openknowledge-core/utils/heading-scan';
import { describe, expect, test } from 'vitest';
import { previewBlocks } from './preview-blocks';

describe('previewBlocks', () => {
  test('reads headings, paragraphs, list items and tasks without their markup', () => {
    const markdown = [
      '---',
      'title: Handbook',
      '---',
      '# Team **handbook**',
      '',
      'How we [work](https://example.com) together,',
      'day to day.',
      '',
      '## Onboarding',
      '- Read the `README`',
      '* Meet [[people/ada|Ada]]',
      '- [ ] Set up your laptop',
      '- [x] Get a badge',
      '1. First week',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Team handbook' },
      { kind: 'p', text: 'How we work together, day to day.' },
      { kind: 'h2', text: 'Onboarding' },
      { kind: 'li', text: 'Read the README' },
      { kind: 'li', text: 'Meet Ada' },
      { kind: 'task', text: 'Set up your laptop', done: false },
      { kind: 'task', text: 'Get a badge', done: true },
      { kind: 'li', text: 'First week' },
    ]);
  });

  test('skips code blocks, tables, rules and images', () => {
    const markdown = [
      '# Notes',
      '```ts',
      'const secret = 1;',
      '```',
      '| a | b |',
      '| - | - |',
      '---',
      '![[diagram.png]]',
      'Done.',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Notes' },
      { kind: 'p', text: 'Done.' },
    ]);
  });

  test('previews a document that opens with an image as its first paragraph', () => {
    const markdown = ['![Team photo at the offsite](./team.png)', '', 'How we work together.'].join(
      '\n',
    );
    expect(previewBlocks(markdown)).toEqual([{ kind: 'p', text: 'How we work together.' }]);
  });

  test('leaves out a line that holds only images', () => {
    const markdown = [
      '# Handbook',
      '![Team photo](./team.png) ![Logo](./logo.png "Our logo")',
      '',
      'How we work together.',
      '[![Build status](https://ci.example/badge.svg)](https://ci.example)',
      '- ![Icon](./icon.png)',
      '- Read the guide',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Handbook' },
      { kind: 'p', text: 'How we work together.' },
      { kind: 'li', text: 'Read the guide' },
    ]);
  });

  test('keeps the alt text of an image inside a line of text', () => {
    expect(previewBlocks('Meet the team ![Team photo](./team.png) at the offsite.')).toEqual([
      { kind: 'p', text: 'Meet the team Team photo at the offsite.' },
    ]);
  });

  test('stops after the limit', () => {
    const markdown = Array.from({ length: 30 }, (_, index) => `- item ${index}`).join('\n');
    expect(previewBlocks(markdown, 5)).toHaveLength(5);
  });

  test('gives nothing for an empty document', () => {
    expect(previewBlocks('---\ntitle: x\n---\n\n')).toEqual([]);
  });

  test.each([
    ['four spaces', '    '],
    ['a tab', '\t'],
  ])('resolves mention names in nested bullets indented with %s', (_label, indentation) => {
    const name = 'Ada *Lovelace* & <Team>';
    const markdown = [
      '- Team **handbook**',
      '  - [Contacts](https://example.com/contacts)',
      `${indentation}- Ask **<@usr_7km2xp9qa4ls>** about the \`release\``,
    ].join('\n');

    expect(resolveHeadingMentions(markdown, () => name)).toContain(`Ask **${name}**`);

    const blocks = previewBlocks(markdown, 14, () => name);

    expect.soft(blocks).toEqual([
      { kind: 'li', text: 'Team handbook' },
      { kind: 'li', text: 'Contacts' },
      { kind: 'li', text: `Ask ${name} about the release` },
    ]);
    expect(blocks.map((block) => block.text).join('\n')).not.toContain('<@');
  });
});
