import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { expect, test } from 'vitest';
import { brainTreeRows, thisComputerTreeRows } from './brain-tree-rows';
import type { ShellBrain } from './shell-lists';

function brain(name: string, alias: string): ShellBrain {
  return {
    brainId: `prj_${alias}`,
    name,
    description: '',
    alias,
    audience: null,
    availability: 'ready',
    lastOpenedAt: null,
  };
}

test('each brain gets one row named after it, in list order', () => {
  const rows = brainTreeRows([brain('Docs Site', 'docs-site'), brain('Docs', 'docs')]);

  expect([...rows.keys()]).toEqual(['Docs Site', 'Docs']);
  expect(rows.get('Docs')?.alias).toBe('docs');
});

test('brains that share a name stay apart by their address', () => {
  const rows = brainTreeRows([brain('Docs', 'docs'), brain('Docs', 'docs-2')]);

  expect([...rows.keys()]).toEqual(['Docs (docs)', 'Docs (docs-2)']);
});

test('a slash in a brain name does not split the row into a folder', () => {
  const rows = brainTreeRows([brain('Q1/Q2 plans', 'plans')]);

  expect([...rows.keys()]).toEqual(['Q1∕Q2 plans']);
});

test('names that turn into one label after the slash swap keep a row each', () => {
  const rows = brainTreeRows([brain('Q1/Q2', 'plans'), brain('Q1∕Q2', 'plans-2')]);

  expect([...rows.values()].map((row) => row.alias)).toEqual(['plans', 'plans-2']);
  expect([...rows.keys()]).toEqual(['Q1∕Q2', 'Q1∕Q2 (plans-2)']);
});

test('a brain named like the suffixed label of two namesakes keeps a row of its own', () => {
  const rows = brainTreeRows([
    brain('Docs (docs-2)', 'handbook'),
    brain('Docs', 'docs'),
    brain('Docs', 'docs-2'),
  ]);

  expect([...rows.values()].map((row) => row.alias)).toEqual(['handbook', 'docs', 'docs-2']);
});

function localBrain(brainId: string, name: string, folder: string | null): LocalListedBrain {
  return {
    id: brainId,
    name,
    lastOpenedAt: null,
    createdAt: null,
    folder,
    availability: { kind: 'available' },
  };
}

function labels(brains: readonly LocalListedBrain[]) {
  return [...thisComputerTreeRows(brains)].map(([label, row]) => ({
    label,
    brainId: row.brain.id,
    title: row.title,
  }));
}

test("a brain on this computer gets one row named after it, and brains sharing a name are told apart by the name of the folder holding each one's folder", () => {
  expect(
    labels([
      localBrain('brn_work', 'Notes', '/Users/ana/work/Notes'),
      localBrain('brn_atlas', 'Atlas', '/Users/ana/Atlas'),
      localBrain('brn_home', 'Notes', '/Users/ana/home/Notes'),
    ]),
  ).toEqual([
    { label: 'Notes (work)', brainId: 'brn_work', title: 'Notes (/Users/ana/work/Notes)' },
    { label: 'Atlas', brainId: 'brn_atlas', title: undefined },
    { label: 'Notes (home)', brainId: 'brn_home', title: 'Notes (/Users/ana/home/Notes)' },
  ]);
});

test('brains sharing a name whose folders sit in folders of one name are told apart by their whole folders', () => {
  expect(
    labels([
      localBrain('brn_a', 'Notes', '/Volumes/A/work/Notes'),
      localBrain('brn_b', 'Notes', '/Volumes/B/work/Notes'),
    ]).map(({ label }) => label),
  ).toEqual(['Notes (∕Volumes∕A∕work∕Notes)', 'Notes (∕Volumes∕B∕work∕Notes)']);
});

test('a brain whose folder is not known keeps a row of its own beside a namesake, numbered and never named by its id', () => {
  expect(
    labels([
      localBrain('brn_named', 'Notes', '/Users/ana/work/Notes'),
      localBrain('brn_unreadable', 'Notes', null),
    ]).map(({ label, brainId }) => [label, brainId]),
  ).toEqual([
    ['Notes (work)', 'brn_named'],
    ['Notes (2)', 'brn_unreadable'],
  ]);
});

test('brains sharing a name on Windows are told apart by the folder holding each one', () => {
  expect(
    labels([
      localBrain('brn_work', 'Notes', 'C:\\Users\\ana\\work\\Notes'),
      localBrain('brn_home', 'Notes', 'D:\\home\\Notes'),
    ]).map(({ label }) => label),
  ).toEqual(['Notes (work)', 'Notes (home)']);
});
