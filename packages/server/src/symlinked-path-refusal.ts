import { type BrainOperationError, operationProblem } from './brain-operation-error.ts';

export type SymlinkFinder = (contentRelativePath: string) => string | undefined;

export type SymlinkedPathUse = 'edit' | 'destination' | 'restore';

export interface SymlinkedPath {
  readonly path: string;
  readonly link: string;
}

export function symlinkAdvice({ path, link }: SymlinkedPath, use: SymlinkedPathUse): string {
  if (use === 'restore') return 'Move or remove the link to restore it here.';
  if (use === 'destination') return "Choose a path that isn't a link or inside one.";
  return link === path
    ? 'Edit the file it links to instead.'
    : 'Edit the file in the folder it links to instead.';
}

export function symlinkedPathMessage(found: SymlinkedPath, use: SymlinkedPathUse): string {
  return `'${found.link}' is a link, so it isn't synced. ${symlinkAdvice(found, use)}`;
}

function symlinkedPathProblem(found: SymlinkedPath, use: SymlinkedPathUse): BrainOperationError {
  return operationProblem(400, 'symlink-refused', symlinkedPathMessage(found, use));
}

type CheckedPaths = Iterable<string> | (() => Iterable<string>);

export function findSymlinkedPath(
  findSymlink: SymlinkFinder | undefined,
  paths: CheckedPaths,
): SymlinkedPath | undefined {
  if (findSymlink === undefined) return undefined;
  for (const path of typeof paths === 'function' ? paths() : paths) {
    const link = findSymlink(path);
    if (link !== undefined) return { path, link };
  }
  return undefined;
}

export function refuseSymlinkedPaths(
  findSymlink: SymlinkFinder | undefined,
  use: SymlinkedPathUse,
  paths: CheckedPaths,
): void {
  const found = findSymlinkedPath(findSymlink, paths);
  if (found !== undefined) throw symlinkedPathProblem(found, use);
}
