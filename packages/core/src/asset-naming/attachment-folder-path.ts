import { SUPPORTED_DOC_EXTENSIONS } from '../constants/doc-extensions.ts';
import { BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH } from '../constants/upload.ts';
import {
  type AttachmentFolderPathValueIssue,
  attachmentFolderPathValueIssues,
  DEFAULT_ATTACHMENT_FOLDER_PATH,
} from '../settings/list.ts';
import {
  type AttachmentFolderPathPart,
  type AttachmentFolderPathVariable,
  countAttachmentFolderPathVariables,
  parseAttachmentFolderPath,
} from './attachment-folder-path-rules.ts';

export {
  ATTACHMENT_FOLDER_PATH_VARIABLES,
  type AttachmentFolderPathPart,
  type AttachmentFolderPathVariableIssue,
  attachmentFolderPathVariableIssue,
  describeAttachmentFolderPathVariableIssue,
  isUsableAttachmentFolderPath,
  isValidAttachmentFolderPath,
  parseAttachmentFolderPath,
} from './attachment-folder-path-rules.ts';

export function normalizeAttachmentFolderPath(value: string): string {
  const trimmed = value.trim();
  return trimmed === '' ? DEFAULT_ATTACHMENT_FOLDER_PATH : trimmed;
}

export function canonicalAttachmentFolderPath(value: string): string {
  const normalized = normalizeAttachmentFolderPath(value);
  if (normalized === '.') return '/';
  if (normalized.startsWith('./') || normalized.startsWith('/')) return normalized;
  return `/${normalized}`;
}

function expandAttachmentFolderPath(
  value: string,
  variables: Record<AttachmentFolderPathVariable, string>,
): string {
  return parseAttachmentFolderPath(value)
    .map((part) => (part.kind === 'variable' ? variables[part.name] : part.text))
    .join('');
}

function documentFilenameVariable(docFile: string): string {
  const lower = docFile.toLowerCase();
  const docExt = SUPPORTED_DOC_EXTENSIONS.find((candidate) => lower.endsWith(candidate));
  return docExt ? docFile.slice(0, -docExt.length) : '';
}

export function attachmentFolderForDocument(attachmentFolderPath: string, docPath: string): string {
  const slash = docPath.lastIndexOf('/');
  const docDir = slash === -1 ? '' : docPath.slice(0, slash);
  const filename = documentFilenameVariable(docPath.slice(slash + 1));
  const normalized = normalizeAttachmentFolderPath(attachmentFolderPath);
  const template =
    filename === '' && countAttachmentFolderPathVariables(parseAttachmentFolderPath(normalized)) > 0
      ? BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH
      : normalized;
  const expanded = expandAttachmentFolderPath(template, { filename });
  const docRelative = expanded.startsWith('./');
  const rest = docRelative ? expanded.slice(2) : expanded;
  return [...(docRelative ? [docDir] : []), ...rest.split('/')]
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

export function attachmentFolderSegmentMatcher(segment: string): (candidate: string) => boolean {
  const parts = parseAttachmentFolderPath(segment);
  if (countAttachmentFolderPathVariables(parts) !== 1) return (candidate) => candidate === segment;
  const variableIndex = parts.findIndex((part) => part.kind === 'variable');
  const textOf = (side: readonly AttachmentFolderPathPart[]) =>
    side.map((part) => part.text).join('');
  const prefix = textOf(parts.slice(0, variableIndex));
  const suffix = textOf(parts.slice(variableIndex + 1));
  return (candidate) =>
    candidate.length > prefix.length + suffix.length &&
    candidate.startsWith(prefix) &&
    candidate.endsWith(suffix);
}

const RESERVED_FOLDER_NAME_CHARACTERS = /[<>:"\\|?*]/;

export type AttachmentFolderPathInputIssue =
  | AttachmentFolderPathValueIssue
  | { kind: 'reserved-character' }
  | { kind: 'surrounding-space' }
  | { kind: 'missing-prefix' }
  | { kind: 'empty-folder-name' }
  | { kind: 'trailing-slash' }
  | { kind: 'single-brace' };

function hasSingleBrace(path: string): boolean {
  return parseAttachmentFolderPath(path).some(
    (part) => part.kind === 'text' && /[{}]/.test(part.text),
  );
}

export function attachmentFolderPathInputIssue(
  path: string,
): AttachmentFolderPathInputIssue | null {
  if (RESERVED_FOLDER_NAME_CHARACTERS.test(path)) return { kind: 'reserved-character' };
  const [valueIssue] = attachmentFolderPathValueIssues(path);
  if (valueIssue !== undefined) return valueIssue;
  if (path !== path.trim()) return { kind: 'surrounding-space' };
  if (!path.startsWith('./') && !path.startsWith('/')) return { kind: 'missing-prefix' };
  if (path.includes('//')) return { kind: 'empty-folder-name' };
  if (path !== './' && path !== '/' && path.endsWith('/')) return { kind: 'trailing-slash' };
  if (hasSingleBrace(path)) return { kind: 'single-brace' };
  return null;
}
