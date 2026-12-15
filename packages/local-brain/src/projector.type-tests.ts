import type { HeldName } from './projector.ts';

const _linkAtNewPath: HeldName = {
  relPath: 'new.md',
  kind: 'document',
  hazard: 'symlink',
  atNewPath: true,
};
void _linkAtNewPath;

const _hardLinkAtNewPath: HeldName = {
  relPath: 'new.md',
  kind: 'document',
  hazard: 'hard-link',
  atNewPath: true,
};
void _hardLinkAtNewPath;

const _folderLinkAtNewPath: HeldName = {
  relPath: 'sub',
  kind: 'folder',
  hazard: 'symlink',
  // @ts-expect-error -- a link where a folder should be is released by the folder itself, so it never takes the new-path answer that offers removal.
  atNewPath: true,
};
void _folderLinkAtNewPath;

const _wrongTypeAtNewPath: HeldName = {
  relPath: 'new.md',
  kind: 'document',
  hazard: 'file-type',
  // @ts-expect-error -- a path of the wrong type has one release wherever it is, so it carries no new-path mark.
  atNewPath: true,
};
void _wrongTypeAtNewPath;
