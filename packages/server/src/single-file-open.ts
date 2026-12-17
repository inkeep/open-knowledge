import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  CLI_NAME,
  OPENKNOWLEDGE_BRAIN_MARKER,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core';
import { EPHEMERAL_BRAIN_DIR_PREFIX } from '@inkeep/openknowledge-core/brain-discovery';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isSupportedDocFile } from './doc-extensions.ts';
import { findEnclosingBrainRoot, isProjectRoot } from './fs/find-brain-root.ts';
import { canonicalizeForCompare } from './home-brain-root.ts';

export class SingleFileNotFoundError extends Error {
  readonly filePath: string;
  constructor(filePath: string) {
    super(`File not found: ${filePath}`);
    this.filePath = filePath;
    this.name = 'SingleFileNotFoundError';
  }
}

export class SingleFileNotAFileError extends Error {
  readonly filePath: string;
  constructor(filePath: string) {
    super(`Not a file: ${filePath}. \`${CLI_NAME} <file>\` opens a single markdown file.`);
    this.filePath = filePath;
    this.name = 'SingleFileNotAFileError';
  }
}

export class SingleFileBrainOverrideError extends Error {
  readonly projectRoot: string;
  constructor(brainRoot: string, reason: string) {
    super(`Cannot open with --brain ${brainRoot}: ${reason}`);
    this.projectRoot = brainRoot;
    this.name = 'SingleFileProjectOverrideError';
  }
}

export class SingleFileNotMarkdownError extends Error {
  readonly filePath: string;
  constructor(filePath: string) {
    super(`OpenKnowledge edits markdown files (.md / .mdx): ${filePath}`);
    this.filePath = filePath;
    this.name = 'SingleFileNotMarkdownError';
  }
}

export type SingleFileOpenPlan =
  | {
      readonly mode: 'project';
      readonly projectRoot: string;
      readonly documentPath: string;
      readonly path: DocumentPath;
      readonly canonicalFilePath: string;
    }
  | {
      readonly mode: 'ephemeral';
      readonly canonicalFilePath: string;
      readonly contentDir: string;
      readonly singleDocRelPath: string;
      readonly documentPath: string;
      readonly path: DocumentPath;
    };

export interface PrepareSingleFileOpenOptions {
  readonly projectRoot?: string;
}

export function prepareSingleFileOpen(
  filePath: string,
  options: PrepareSingleFileOpenOptions = {},
): SingleFileOpenPlan {
  if (!isSupportedDocFile(filePath)) {
    throw new SingleFileNotMarkdownError(filePath);
  }

  let canonicalFilePath: string;
  try {
    canonicalFilePath = canonicalizeForCompare(realpathSync(resolve(filePath)));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SingleFileNotFoundError(filePath);
    }
    throw err;
  }

  if (!statSync(canonicalFilePath).isFile()) {
    throw new SingleFileNotAFileError(filePath);
  }

  const fileDir = dirname(canonicalFilePath);

  if (options.projectRoot !== undefined) {
    const brainRoot = canonicalizeForCompare(resolve(options.projectRoot));
    if (!isProjectRoot(brainRoot)) {
      throw new SingleFileBrainOverrideError(
        brainRoot,
        `no ${OPENKNOWLEDGE_BRAIN_MARKER} there, so it is not an OpenKnowledge brain root`,
      );
    }
    const relPath = relative(brainRoot, canonicalFilePath);
    if (relPath.startsWith('..') || isAbsolute(relPath)) {
      throw new SingleFileBrainOverrideError(
        brainRoot,
        `${canonicalFilePath} is not inside that brain's folder`,
      );
    }
    const path = relPath.split(sep).join('/');
    return {
      mode: 'project',
      projectRoot: brainRoot,
      documentPath: storedDocumentPath(path),
      path: storedDocumentPath(path),
      canonicalFilePath,
    };
  }

  const hit = findEnclosingBrainRoot(fileDir);
  if (hit) {
    const brainRoot = hit.rootPath;
    const relPath = relative(brainRoot, canonicalFilePath).split(sep).join('/');
    return {
      mode: 'project',
      projectRoot: brainRoot,
      documentPath: storedDocumentPath(relPath),
      path: storedDocumentPath(relPath),
      canonicalFilePath,
    };
  }

  const singleDocRelPath = basename(canonicalFilePath);
  return {
    mode: 'ephemeral',
    canonicalFilePath,
    contentDir: fileDir,
    singleDocRelPath,
    documentPath: storedDocumentPath(singleDocRelPath),
    path: storedDocumentPath(singleDocRelPath),
  };
}

export { EPHEMERAL_BRAIN_DIR_PREFIX };

const SINGLE_FILE_FOLDER_RECORD = 'single-file-folder';

export function seedEphemeralBrainDir(brainDir: string, contentDir: string): string {
  const okDir = resolve(brainDir, OPENKNOWLEDGE_DIR);
  mkdirSync(okDir, { recursive: true });
  writeFileSync(
    resolve(okDir, 'config.yml'),
    `# Ephemeral single-file session (\`${CLI_NAME} <file>\`). Throwaway — safe to delete.\nvalidation:\n  links: off\n`,
    'utf-8',
  );
  writeFileSync(resolve(okDir, SINGLE_FILE_FOLDER_RECORD), contentDir, 'utf-8');
  writeFileSync(resolve(okDir, '.gitignore'), 'local/\n', 'utf-8');
  return brainDir;
}

export function singleFileSessionFolder(brainDir: string): string | undefined {
  const record = resolve(brainDir, OPENKNOWLEDGE_DIR, SINGLE_FILE_FOLDER_RECORD);
  return existsSync(record) ? readFileSync(record, 'utf-8') : undefined;
}

export function createEphemeralBrainDir(contentDir: string): string {
  return seedEphemeralBrainDir(
    mkdtempSync(resolve(tmpdir(), EPHEMERAL_BRAIN_DIR_PREFIX)),
    contentDir,
  );
}
