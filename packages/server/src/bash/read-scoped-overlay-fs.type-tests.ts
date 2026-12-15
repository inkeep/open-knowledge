import type { OverlayFs } from 'just-bash';

export type ScopedReads =
  | 'readFile'
  | 'readFileBytes'
  | 'readFileBuffer'
  | 'exists'
  | 'stat'
  | 'lstat'
  | 'readdir'
  | 'readdirWithFileTypes'
  | 'readlink'
  | 'realpath'
  | 'getAllPaths';
type ReadonlyWrites =
  | 'writeFile'
  | 'appendFile'
  | 'mkdir'
  | 'createExclusive'
  | 'rm'
  | 'cp'
  | 'mv'
  | 'chmod'
  | 'symlink'
  | 'link'
  | 'utimes';
type VirtualInitialization = 'mkdirSync' | 'writeFileSync';
type PureOperations = 'getMountPoint' | 'resolvePath';
type ClassifiedOperation = ScopedReads | ReadonlyWrites | VirtualInitialization | PureOperations;
declare const assertClassified: <T extends never>() => T;

assertClassified<Exclude<keyof OverlayFs, ClassifiedOperation>>();

type ExtendedOverlayFs = OverlayFs & { futureRead(): Promise<string> };
type UnclassifiedAddedOperation = Exclude<keyof ExtendedOverlayFs, ClassifiedOperation>;
// @ts-expect-error A dependency-added operation must require classification.
assertClassified<UnclassifiedAddedOperation>();
