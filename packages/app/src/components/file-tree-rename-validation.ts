import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { isPagePath } from '@/lib/listed-entry';
import { normalizePathInput } from '@/lib/path-input';

type RenameDestinationValidation = { kind: 'allow'; destinationPath: string };

export function getFileExtension(path: string): string {
  const lastSlash = path.lastIndexOf('/');
  const basename = lastSlash < 0 ? path : path.slice(lastSlash + 1);
  const lastDot = basename.lastIndexOf('.');
  if (lastDot <= 0) return '';
  return basename.slice(lastDot);
}

export function replaceFileExtension(path: string, newExt: string): string {
  const lastSlash = path.lastIndexOf('/');
  const dir = lastSlash < 0 ? '' : path.slice(0, lastSlash + 1);
  const basename = lastSlash < 0 ? path : path.slice(lastSlash + 1);
  const lastDot = basename.lastIndexOf('.');
  const basenameNoExt = lastDot <= 0 ? basename : basename.slice(0, lastDot);
  return `${dir}${basenameNoExt}${newExt}`;
}

function collapseDoubledDocumentExtension(destinationPath: string, sourceExt: string): string {
  if (!isPagePath(sourceExt)) return destinationPath;
  if (!destinationPath.endsWith(sourceExt)) return destinationPath;
  const withoutRetainedExt = destinationPath.slice(0, -sourceExt.length);
  return isPagePath(getFileExtension(withoutRetainedExt)) ? withoutRetainedExt : destinationPath;
}

export function validateAndCoerceRenameDestination(
  sourcePath: string,
  destinationPath: string,
  isFolder: boolean,
): RenameDestinationValidation {
  if (isFolder) return { kind: 'allow', destinationPath };
  const sourceExt = getFileExtension(sourcePath);
  if (sourceExt === '') return { kind: 'allow', destinationPath };
  const destExt = getFileExtension(destinationPath);
  return {
    kind: 'allow',
    destinationPath: destExt
      ? collapseDoubledDocumentExtension(destinationPath, sourceExt)
      : replaceFileExtension(destinationPath, sourceExt),
  };
}

export function inlineDestination(source: string, raw: string, isFolder: boolean) {
  const kind = isFolder ? 'folder' : 'file';
  const name = normalizePathInput(raw, 'name', kind);
  if (!name.ok) return name;
  const path = source.slice(0, source.lastIndexOf('/') + 1) + name.path;
  const { destinationPath } = validateAndCoerceRenameDestination(source, path, isFolder);
  return validateDestinationPath(destinationPath, kind);
}
