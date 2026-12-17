export class DuplicateNameExhaustedError extends Error {
  readonly sourcePath: string;
  constructor(sourcePath: string) {
    super(`Could not find an available duplicate name for ${sourcePath}`);
    this.sourcePath = sourcePath;
    this.name = 'DuplicateNameExhaustedError';
  }
}

export function splitContentPath(path: string): { parent: string; basename: string } {
  const slash = path.lastIndexOf('/');
  if (slash === -1) return { parent: '', basename: path };
  return { parent: path.slice(0, slash), basename: path.slice(slash + 1) };
}

function joinContentPath(parent: string, basename: string): string {
  return parent ? `${parent}/${basename}` : basename;
}

function duplicateBasename(basename: string, attempt: number): string {
  return attempt === 1 ? `${basename} copy` : `${basename} copy ${attempt}`;
}

function splitExtension(basename: string): { stem: string; ext: string } {
  const dot = basename.lastIndexOf('.');
  if (dot <= 0) return { stem: basename, ext: '' };
  return { stem: basename.slice(0, dot), ext: basename.slice(dot) };
}

export function nextAvailableDuplicateAssetPath(
  sourcePath: string,
  isTaken: (candidatePath: string) => boolean,
): string {
  const { parent, basename } = splitContentPath(sourcePath);
  const { stem, ext } = splitExtension(basename);
  for (let attempt = 1; attempt <= 10_000; attempt += 1) {
    const candidate = joinContentPath(parent, `${duplicateBasename(stem, attempt)}${ext}`);
    if (!isTaken(candidate)) return candidate;
  }
  throw new DuplicateNameExhaustedError(sourcePath);
}

export function nextAvailableDuplicatePath(
  sourceDocumentPath: string,
  docExists: (documentPath: string) => boolean,
): { documentPath: string; attempt: number } {
  const { parent, basename } = splitContentPath(sourceDocumentPath);
  for (let attempt = 1; attempt <= 10_000; attempt += 1) {
    const candidate = joinContentPath(parent, duplicateBasename(basename, attempt));
    if (!docExists(candidate)) return { documentPath: candidate, attempt };
  }
  throw new DuplicateNameExhaustedError(sourceDocumentPath);
}
