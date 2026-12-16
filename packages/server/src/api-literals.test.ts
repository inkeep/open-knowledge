import { Project } from 'ts-morph';
import { expect, test } from 'vitest';
import { extractApiLiterals } from './api-literals.test-helper.ts';

function pathsIn(written: string): readonly string[] {
  const source = written.replaceAll('<', '${').replaceAll('>', '}');
  const project = new Project({ useInMemoryFileSystem: true });
  const file = project.createSourceFile('caller.ts', source);
  return extractApiLiterals(file, 'caller.ts').flatMap((literal) =>
    literal.kind === 'own-origin' ? literal.paths : [],
  );
}

test.each([
  ["fetch('/api/create-page')", '/api/create-page'],
  ['fetch(`/brains/<brainId>/api/create-page`)', '/api/create-page'],
  ['fetch(`/projects/<id>/api/rename-path`)', '/api/rename-path'],
  ['fetch(`/<workspace>/<brain>/api/delete-path`)', '/api/delete-path'],
  ['fetch(`<base>/brains/<brainId>/api/create-page`)', '/api/create-page'],
  ['fetch(`http://127.0.0.1:<port>/brains/<brainId>/api/create-page`)', '/api/create-page'],
])('%s names %s', (source, path) => {
  expect(pathsIn(source)).toEqual([path]);
});

test('a path whose /api follows an ordinary folder is not a brain route', () => {
  expect(pathsIn("fetch('/docs/reference/api/create-page')")).toEqual([]);
});
