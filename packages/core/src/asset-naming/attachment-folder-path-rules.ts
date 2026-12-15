export const ATTACHMENT_FOLDER_PATH_VARIABLES = ['filename'] as const;

export type AttachmentFolderPathVariable = (typeof ATTACHMENT_FOLDER_PATH_VARIABLES)[number];

export type AttachmentFolderPathPart =
  | { kind: 'text'; text: string; start: number }
  | { kind: 'variable'; text: string; start: number; name: AttachmentFolderPathVariable }
  | { kind: 'unknown-variable'; text: string; start: number; name: string };

export type AttachmentFolderPathVariableIssue =
  | { kind: 'unknown-variable'; variables: string[] }
  | { kind: 'unclosed-braces' }
  | { kind: 'repeated-variable' };

const ATTACHMENT_FOLDER_VARIABLE_PATTERN = /\{\{([^{}\n]+?)\}\}/g;

function isAttachmentFolderPathVariable(name: string): name is AttachmentFolderPathVariable {
  return (ATTACHMENT_FOLDER_PATH_VARIABLES as readonly string[]).includes(name);
}

export function parseAttachmentFolderPath(value: string): AttachmentFolderPathPart[] {
  const parts: AttachmentFolderPathPart[] = [];
  let cursor = 0;
  for (const match of value.matchAll(ATTACHMENT_FOLDER_VARIABLE_PATTERN)) {
    const start = match.index;
    if (start > cursor)
      parts.push({ kind: 'text', text: value.slice(cursor, start), start: cursor });
    const name = (match[1] ?? '').trim();
    parts.push(
      isAttachmentFolderPathVariable(name)
        ? { kind: 'variable', text: match[0], start, name }
        : { kind: 'unknown-variable', text: match[0], start, name },
    );
    cursor = start + match[0].length;
  }
  if (cursor < value.length) parts.push({ kind: 'text', text: value.slice(cursor), start: cursor });
  return parts;
}

export function countAttachmentFolderPathVariables(
  parts: readonly AttachmentFolderPathPart[],
): number {
  return parts.filter((part) => part.kind === 'variable').length;
}

export function attachmentFolderPathVariableIssue(
  value: string,
): AttachmentFolderPathVariableIssue | null {
  const parts = parseAttachmentFolderPath(value);
  const unknown = parts.flatMap((part) => (part.kind === 'unknown-variable' ? [part.text] : []));
  if (unknown.length > 0) return { kind: 'unknown-variable', variables: unknown };
  if (
    parts.some(
      (part) => part.kind === 'text' && (part.text.includes('{{') || part.text.includes('}}')),
    )
  ) {
    return { kind: 'unclosed-braces' };
  }
  if (
    value
      .split('/')
      .some((segment) => countAttachmentFolderPathVariables(parseAttachmentFolderPath(segment)) > 1)
  ) {
    return { kind: 'repeated-variable' };
  }
  return null;
}

export function describeAttachmentFolderPathVariableIssue(
  issue: AttachmentFolderPathVariableIssue,
): string {
  const supported = ATTACHMENT_FOLDER_PATH_VARIABLES.map((name) => `{{${name}}}`).join(', ');
  switch (issue.kind) {
    case 'unknown-variable':
      return `content.attachmentFolderPath uses the unknown variable ${issue.variables.join(', ')}. Supported variables: ${supported}.`;
    case 'unclosed-braces':
      return 'content.attachmentFolderPath has a "{{" or "}}" without its pair.';
    case 'repeated-variable':
      return 'content.attachmentFolderPath uses a variable more than once in one folder name.';
  }
}

export function isValidAttachmentFolderPath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.includes('\0')) return false;
  if (trimmed.includes('\\')) return false;
  const segments = trimmed.split('/');
  const firstFolder = segments.find((segment) => segment !== '' && segment !== '.');
  if (firstFolder !== undefined && /^[A-Za-z]:/.test(firstFolder)) return false;
  if (segments.some((seg) => seg === '..')) return false;
  return true;
}

export function isUsableAttachmentFolderPath(value: string): boolean {
  return isValidAttachmentFolderPath(value) && attachmentFolderPathVariableIssue(value) === null;
}
