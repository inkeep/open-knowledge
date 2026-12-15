import { isTestOnlySourceFile } from './test-only-source-file.mjs';

const SKIP_DIRECTORIES = new Set([
  'test-utils',
  '__tests__',
  'fixtures',
  '__fixtures__',
  '__mocks__',
  'tests',
  'node_modules',
]);

export function rendererSourceDirectory(name: string, atRoot: boolean) {
  return !(atRoot && (name === 'server' || name === 'build')) && !SKIP_DIRECTORIES.has(name);
}

export function rendererSourceFile(name: string) {
  return (
    /\.[cm]?[jt]sx?$/.test(name) &&
    !isTestOnlySourceFile(name) &&
    !/(?:-test-harness|\.(?:test|test-helpers?|type-tests|spec|fixtures?|e2e|stories|reads|read-scope|d))\.[cm]?[jt]sx?$/.test(
      name,
    )
  );
}
