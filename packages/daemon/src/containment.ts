export { type ContainedFile, type ContainedOpen, openContainedFile } from './doc-target.ts';
export { fileIdOf } from './file-id.ts';
export {
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  toPosix,
  WriteEscapeError,
} from './folder-escape.ts';
