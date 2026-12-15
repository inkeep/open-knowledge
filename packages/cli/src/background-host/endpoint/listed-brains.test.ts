import { expect, test } from 'vitest';
import { listedBrains } from './listed-brains.ts';

test('lists a folder brain under the name chosen for it', () => {
  const brains = listedBrains([
    {
      entry: {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        directory: '/state/projects/notes',
        databasePath: '/state/projects/notes/project.sqlite',
        contentRoot: '/Documents/Notes',
        name: 'Field notebook',
      },
    },
  ]);

  expect(brains.map((brain) => brain.name)).toEqual(['Field notebook']);
});

test('answers when a brain’s record was created, and null for a brain whose record cannot be read', () => {
  const brains = listedBrains([
    {
      entry: {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        directory: '/state/projects/notes',
        databasePath: '/state/projects/notes/project.sqlite',
        contentRoot: '/Documents/Notes',
        name: 'Field notebook',
        createdAt: 1_764_000_000_123,
      },
    },
    {
      entry: {
        kind: 'unavailable',
        directory: '/state/projects/damaged',
        projectId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        reason: 'unreadable-database',
        message: 'A local brain database could not be read.',
      },
    },
  ]);

  expect(brains.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
    { id: '0f8fad5b-d9cb-469f-a165-70867728950e', createdAt: '2025-11-24T16:00:00.123Z' },
    { id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', createdAt: null },
  ]);
});

test('answers a brain’s stored description, and an empty one for a brain whose record cannot be read', () => {
  const brains = listedBrains([
    {
      entry: {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: '0f8fad5b-d9cb-469f-a165-70867728950e',
        directory: '/state/projects/notes',
        databasePath: '/state/projects/notes/project.sqlite',
        contentRoot: '/Documents/Notes',
        name: 'Field notebook',
        description: 'Bird counts from the north ridge',
      },
    },
    {
      entry: {
        kind: 'unavailable',
        directory: '/state/projects/damaged',
        projectId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        reason: 'unreadable-database',
        message: 'A local brain database could not be read.',
      },
    },
  ]);

  expect(brains.map(({ id, description }) => ({ id, description }))).toEqual([
    {
      id: '0f8fad5b-d9cb-469f-a165-70867728950e',
      description: 'Bird counts from the north ridge',
    },
    { id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', description: '' },
  ]);
});
