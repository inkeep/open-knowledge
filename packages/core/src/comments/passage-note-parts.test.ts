import { describe, expect, test } from 'vitest';
import { passageNoteForAgent, passageNoteParts } from './passage-note-parts.ts';

const dana = { userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' };

describe('a passage note in the comment token grammar', () => {
  test('splits into text, people with their names, and files with their name and project path', () => {
    expect(
      passageNoteParts('Ask <@usr_7km2xp9qa4ls> about [Plan](/notes/plan.md#budget) now', [dana]),
    ).toEqual([
      { kind: 'text', text: 'Ask ' },
      { kind: 'person', userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' },
      { kind: 'text', text: ' about ' },
      { kind: 'file', label: 'Plan', path: 'notes/plan.md#budget' },
      { kind: 'text', text: ' now' },
    ]);
  });

  test('a file without a label is named by the last part of its path, keeping an mdx extension', () => {
    expect(passageNoteForAgent('see [[guides/intro.mdx]]')).toBe('see intro (guides/intro.mdx)');
  });

  test('a person whose name did not come with the note is given to the agent by their tag alone', () => {
    expect(passageNoteForAgent('Ask <@usr_7km2xp9qa4ls> and <@usr_ab12cd34ef56>', [dana])).toBe(
      'Ask @Dana Scully (<@usr_7km2xp9qa4ls>) and <@usr_ab12cd34ef56>',
    );
  });

  test('escaped token characters read as the text the person typed', () => {
    expect(passageNoteForAgent('keep \\<@ and \\[[ as typed')).toBe('keep <@ and [[ as typed');
  });

  test('a note that does not follow the grammar is shown as it was written', () => {
    expect(passageNoteParts('compare <@x:1> with this')).toEqual([
      { kind: 'text', text: 'compare <@x:1> with this' },
    ]);
  });
});
