import type { FolderSyncBlockedCode } from '@inkeep/openknowledge-core/background-host/control/folder-sync';
import { type ErrorName, readPublicApiRefusal } from '@inkeep/openknowledge-core/public-api';
import {
  type CallToolResult,
  currentErrorCode,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { stringify } from 'yaml';
import type { OutputFormat } from '../output-format.ts';
import {
  EXIT,
  exitForRefusal,
  exitForStatus,
  isClientOutdatedRefusal,
} from './generator/exit-codes.ts';
import { clientOutdatedGuidance } from './generator/failure.ts';
import { brainCliProduct, cliUpdateEligibility } from './running-product.ts';
import { object } from './schema.ts';

export interface BrainIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export const EARLIER_SERVER_CODES = [
  'comments-unavailable',
  'document-not-found',
  'last-message',
  'mention-invalid',
  'message-not-found',
  'no-history',
  'no-such-version',
  'outside-skill-folder',
  'passage-not-found',
  'stored-file',
  'thread-not-found',
  'too-large',
  'invalid-input',
  'not-available-in-profile',
  'import-script-too-large',
  'skills-failed',
  'restore-failed',
  'versions-failed',
  'asset-link-unavailable',
] as const;

type EarlierServerCode = (typeof EARLIER_SERVER_CODES)[number];

type ToolErrorCode = ErrorName | EarlierServerCode;

function codes(...list: readonly ToolErrorCode[]): ReadonlySet<string> {
  return new Set(list);
}

function exits(
  table: Readonly<Partial<Record<ToolErrorCode, number>>>,
): ReadonlyMap<string, number> {
  return new Map(Object.entries(table));
}

const usageCodes = codes(
  'invalid-arguments',
  'invalid-brain',
  'invalid-identity',
  'brain-required',
  'unknown-brain',
  'ambiguous-brain',
  'unknown-tool',
  'legacy-arguments',
  'cloud-brain-required',
  'folder-not-absolute',
  'workspace-required',
);
const missingCodes = codes(
  'not-found',
  'no-such-version',
  'no-history',
  'asset-not-found',
  'doc-not-found',
  'version-not-found',
  'batch-not-found',
  'operation-not-found',
);
const refusedCodes = codes(
  'brain-open-failed',
  'payload-too-large',
  'folder-missing',
  'folder-not-created',
  'folder-not-empty',
  'folder-unreadable',
  'not-a-folder',
  'inside-brain',
  'unsafe-location',
  'brain-files-missing',
  'already-bound',
  'non-empty',
  'unsupported-brain-filesystem',
  'unsupported-project-filesystem',
  'upload-consent-required',
  'git-branches-required',
  'not-bound',
);
const OLDER_CLI_CODES = codes('unknown-tool', 'legacy-arguments');
const olderCliHint = () =>
  `This CLI may be older than OpenKnowledge Cloud. Run \`${brainCliProduct().cliCommandName} status\` to check.`;
const INPUT_VALIDATION_ERROR = 'Input validation error:';
const GLOBAL_SKILL_IMPORT_HINT =
  'To import a local directory or Git repository into your skills on this computer, add --scope global.';

const permissionCodes = codes(
  'brain-action-permission',
  'brain-action-superseded',
  'insufficient-role',
  'workspace-read-only',
  'document-share-only',
  'path-not-allowed',
);
const serviceCodes = codes(
  'brain-action-credential',
  'cloud-sign-in-required',
  'cloud-cli-sign-in-required',
  'cloud-cli-auth-unavailable',
  'cloud-sign-in-refused',
  'cloud-unavailable',
  'cloud-offline',
  'api-unreadable',
  'cloud-token-no-app',
  'cloud-token-signed-out',
  'cloud-token-renewal-failed',
  'cloud-token-timeout',
  'cloud-token-unavailable',
  'cloud-token-permission-denied',
  'cloud-token-invalid-response',
  'cloud-token-bad-request',
  'local-host-unavailable',
  'gateway-unavailable',
  'local-host-refused',
  'local-brains-unavailable',
  'local-request-interrupted',
  'local-connection-blocked',
  'host-mismatch',
  'brains-unavailable',
  'cloud-request-interrupted',
  'download-failed',
  'connection-unauthorized',
  'api-blocked',
  'app-account-owns-sync',
  'brain-create-failed',
);
const retryDependentCodes = codes(
  'api-timeout',
  'api-unreachable',
  'api-canceled',
  'api-overloaded',
  'brain-unavailable',
);

const commentRefusals = exits({
  'comment-document-not-found': EXIT.usage,
  'comment-thread-not-found': EXIT.usage,
  'comment-message-not-found': EXIT.usage,
  'comment-passage-not-found': EXIT.usage,
  'comment-mention-invalid': EXIT.usage,
  'document-not-found': EXIT.usage,
  'thread-not-found': EXIT.usage,
  'message-not-found': EXIT.usage,
  'passage-not-found': EXIT.usage,
  'mention-invalid': EXIT.usage,
  'invalid-request': EXIT.usage,
  forbidden: EXIT.refused,
  'comments-forbidden': EXIT.refused,
  conflict: EXIT.refused,
  'storage-full': EXIT.refused,
  'last-message-not-deletable': EXIT.refused,
  'too-large': EXIT.refused,
  'storage-error': EXIT.failed,
  'last-message': EXIT.refused,
  'comments-unavailable': EXIT.retry,
  'comments-authority-unavailable': EXIT.retry,
});

const brainsRefusals = exits({
  'not-on-this-computer': EXIT.usage,
  'cloud-move-incomplete': EXIT.refused,
  'cloud-move-status-unknown': EXIT.refused,
  'folder-not-confirmed': EXIT.refused,
  'trash-refused': EXIT.refused,
  'trash-unavailable': EXIT.refused,
  'brain-not-stopped': EXIT.retry,
  'brain-not-deleted': EXIT.retry,
  'alias-taken': EXIT.refused,
});

const versionsRefusals = exits({
  'stored-file': EXIT.usage,
  'unsupported-brain': EXIT.usage,
  'asset-precondition-failed': EXIT.refused,
  'outside-skill-folder': EXIT.refused,
});

const execRefusals = codes(
  'outside-brain',
  'reserved-path',
  'secret-path',
  'ignored-path',
  'invalid-name',
  'binary-unsupported',
  'symlink-unsupported',
  'symlink-loop',
  'symlink-kind-mismatch',
  'document-too-large',
  'staged-too-large',
  'too-many-files',
  'name-collision',
  'same-file',
  'read-failed',
  'base-unavailable',
  'base-unreadable',
  'invalid-markdown-content',
  'output-too-large',
  'exec-budget-exceeded',
  'asset-rename-too-many-references',
  'doc-in-conflict',
  'asset-uploading',
  'links-not-ready',
  'case-clash',
  'page-extension',
  'brain-changed',
  'document-busy',
  'cwd-not-found',
  'storage-full',
  'storage-limit-reached',
  'overwrite-unread',
  'storage-quota-exceeded',
);

export function errorCodeExit(
  answered: string,
  retryable: unknown,
  status?: unknown,
): number | undefined {
  const code = currentErrorCode(answered);
  if (code === 'client-outdated') return EXIT.outdated;
  if (refusedCodes.has(code)) return EXIT.refused;
  if (usageCodes.has(code) || missingCodes.has(code)) return EXIT.usage;
  if (retryDependentCodes.has(code)) return retryable === true ? EXIT.retry : EXIT.service;
  if (serviceCodes.has(code)) return EXIT.service;
  if (permissionCodes.has(code)) return retryable === true ? EXIT.retry : EXIT.refused;
  if (typeof status !== 'number') return undefined;
  const byStatus = exitForStatus(status);
  if (byStatus === EXIT.retry && retryable === false) return undefined;
  return retryable === true && byStatus === EXIT.refused ? EXIT.retry : byStatus;
}

export function brainErrorExitCode(code: string, retryable: unknown, status?: unknown): number {
  return errorCodeExit(code, retryable, status) ?? (retryable === true ? EXIT.retry : EXIT.service);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

const BLOCKED_EXITS = {
  'review-pending': EXIT.refused,
  conflict: EXIT.refused,
  'needs-attention': EXIT.refused,
  'git-branches-required': EXIT.refused,
  'folder-missing': EXIT.refused,
  'auth-expired': EXIT.service,
  locked: EXIT.service,
  'disk-full': EXIT.service,
  offline: EXIT.service,
  error: EXIT.service,
} as const satisfies Record<FolderSyncBlockedCode, number>;

const blockedExits: ReadonlyMap<unknown, number> = new Map(Object.entries(BLOCKED_EXITS));

function folderSyncResultExit(body: Record<string, unknown>): number {
  switch (body.result) {
    case 'syncing':
      return EXIT.retry;
    case 'created-not-synced':
      return EXIT.service;
    case 'blocked':
      return (
        (object(body.blocked) ? blockedExits.get(body.blocked.code) : undefined) ?? EXIT.refused
      );
    default:
      return EXIT.ok;
  }
}

function resultExitCode(tool: string, body: Record<string, unknown>, isError = false): number {
  if (object(body.error)) {
    const refused = exitForRefusal(body.error.data);
    if (refused !== undefined) return refused;
    const code =
      typeof body.error.code === 'string' ? currentErrorCode(body.error.code) : body.error.code;
    const coded =
      typeof code === 'string'
        ? errorCodeExit(code, body.error.retryable, body.error.status)
        : undefined;
    if (coded !== undefined) return coded;
    const toolExit =
      typeof code !== 'string'
        ? undefined
        : tool === 'comments'
          ? commentRefusals.get(code)
          : tool === 'versions'
            ? versionsRefusals.get(code)
            : tool === 'brains'
              ? brainsRefusals.get(code)
              : undefined;
    if (toolExit !== undefined) return toolExit;
    if (body.error.retryable === true || code === 'brain-busy') return EXIT.retry;
    if (
      ['exec', 'skills', 'versions'].includes(tool) &&
      typeof code === 'string' &&
      execRefusals.has(code)
    )
      return EXIT.refused;
    return 1;
  }
  if (isError) return 1;
  if (tool === 'brains') return folderSyncResultExit(body);
  if (tool === 'exec' && object(body.duplicateOf))
    return count(body.duplicateOf.changedSince) > 0 ? EXIT.refused : EXIT.ok;
  return tool === 'exec' ? count(body.exitCode) : 0;
}

function refusedInput(result: CallToolResult): Record<string, unknown> | undefined {
  if (result.structuredContent !== undefined || result.isError !== true) return undefined;
  const first = result.content?.[0];
  const text = first?.type === 'text' ? first.text : undefined;
  if (text === undefined || !text.startsWith(INPUT_VALIDATION_ERROR)) return undefined;
  return {
    error: {
      code: text.includes('legacy-arguments:') ? 'legacy-arguments' : 'invalid-arguments',
      message: text,
      retryable: false,
    },
  };
}

export function refusesToolInput(result: CallToolResult): boolean {
  const refused = refusedInput(result);
  return object(refused?.error) && refused.error.code === 'invalid-arguments';
}

export function refusesOnlyArgument(result: CallToolResult, tool: string, name: string): boolean {
  const refused = refusedInput(result);
  return (
    object(refused?.error) &&
    refused.error.code === 'invalid-arguments' &&
    typeof refused.error.message === 'string' &&
    refused.error.message.includes(`\`${tool}\` does not take \`${name}\`. It takes `)
  );
}

function execChangeSummary(entries: readonly unknown[]): string {
  const changes = entries.flatMap((entry) =>
    object(entry) && typeof entry.path === 'string'
      ? [{ path: entry.path, op: String(entry.op) }]
      : [],
  );
  const counted = (verb: string, noun: string, matches: (op: string) => boolean) => {
    const total = changes.filter((change) => matches(change.op)).length;
    return total === 0 ? [] : [`${verb} ${total} ${noun}${total === 1 ? '' : 's'}`];
  };
  const parts = [
    ...counted('wrote', 'path', (op) => !['delete', 'rename', 'mkdir'].includes(op)),
    ...counted('deleted', 'path', (op) => op === 'delete'),
    ...counted('moved', 'path', (op) => op === 'rename'),
    ...counted('created', 'folder', (op) => op === 'mkdir'),
  ].join(', ');
  const paths = changes.map((change) => change.path);
  return `${parts.charAt(0).toUpperCase()}${parts.slice(1)}: ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}.`;
}

const WRITE_TIME_ADVISORIES = new Set(['content_divergence', 'disk_edit_reconciled']);

function execAdvisoryLines(body: Record<string, unknown>): string[] {
  const entries = Array.isArray(body.advisories) ? body.advisories.filter(object) : [];
  const notices = entries.flatMap((entry) =>
    (Array.isArray(entry.warnings) ? entry.warnings : []).flatMap((warning) =>
      object(warning) && WRITE_TIME_ADVISORIES.has(String(warning.code))
        ? [`${String(entry.path)}: ${String(warning.code)}; read it again before editing.`]
        : [],
    ),
  );
  const findings =
    entries
      .flatMap((entry) => [entry.warnings, entry.brokenLinks])
      .flatMap((list) => (Array.isArray(list) ? list : [])).length - notices.length;
  const unchanged = Array.isArray(body.unchanged)
    ? body.unchanged.flatMap((entry) =>
        object(entry) && typeof entry.path === 'string'
          ? [`${entry.path} (${String(entry.op)})`]
          : [],
      )
    : [];
  const warnings = (Array.isArray(body.warnings) ? body.warnings : []).flatMap((warning) =>
    object(warning) ? [`${String(warning.code)}: ${String(warning.detail)}`] : [],
  );
  const lines = [
    ...notices,
    ...(unchanged.length === 0
      ? []
      : [
          `Unchanged ${unchanged.length} ${unchanged.length === 1 ? 'path' : 'paths'}: ${unchanged.slice(0, 5).join(', ')}${unchanged.length > 5 ? ', …' : ''}.`,
        ]),
    ...warnings,
  ];
  if (findings === 0) return lines;
  const hint =
    Array.isArray(body.wrote) && body.wrote.length > 0
      ? 'read the changed files with --advise --json'
      : 'rerun with --json';
  return [...lines, `${findings} ${findings === 1 ? 'advisory' : 'advisories'}; ${hint}`];
}

export function printBrainResult(
  tool: string,
  result: CallToolResult,
  format: OutputFormat,
  io: BrainIo,
): number {
  const refused = refusedInput(result);
  const answer = result.structuredContent ?? refused;
  if (!object(answer)) {
    io.err('The brain returned no structured result. Retry after checking the brain host.\n');
    return EXIT.service;
  }
  const outdated = isClientOutdatedRefusal(answer);
  const body =
    outdated &&
    object(answer.error) &&
    (answer.error.status !== undefined || cliUpdateEligibility() === 'self-managed')
      ? {
          ...answer,
          error: {
            ...answer.error,
            message: `${clientOutdatedGuidance().what} ${clientOutdatedGuidance().next}`,
            retryable: false,
          },
        }
      : answer;
  const filesRead =
    tool === 'exec' && Array.isArray(body.filesRead) ? body.filesRead.filter(object) : [];
  const failedDownloads = filesRead.filter((file) => typeof file.downloadError === 'string');
  const code = outdated
    ? EXIT.outdated
    : failedDownloads.length > 0
      ? EXIT.service
      : resultExitCode(tool, body, result.isError);
  const json = format === 'json';
  if (json) io.out(`${JSON.stringify(body, null, 2)}\n`);
  else if (tool !== 'exec') {
    if (!object(body.error)) io.out(stringify(body, { lineWidth: 0 }));
  } else {
    if (typeof body.stdout === 'string') io.out(body.stdout);
    const saved = filesRead
      .filter((file) => typeof file.localPath === 'string')
      .map((file) => `Saved ${String(file.path)} to ${String(file.localPath)}\n`)
      .join('');
    if (saved)
      io.out(
        `${typeof body.stdout === 'string' && body.stdout && !body.stdout.endsWith('\n') ? '\n' : ''}${saved}`,
      );
    if (typeof body.stderr === 'string' && body.stderr) io.err(body.stderr);
  }
  let unterminated =
    !json &&
    tool === 'exec' &&
    typeof body.stderr === 'string' &&
    body.stderr !== '' &&
    !body.stderr.endsWith('\n');
  const summary = (text: string) => {
    io.err(`${unterminated ? '\n' : ''}${text}\n`);
    unterminated = false;
  };
  if (object(body.error)) {
    summary(
      `${String(body.error.code)}: ${typeof body.error.message === 'string' ? body.error.message : 'The tool failed.'}`,
    );
    if (!json && tool !== 'exec') {
      const { code: _code, message: _message, ...detail } = body.error;
      if (Object.keys(detail).length > 0) io.err(stringify(detail, { lineWidth: 0 }));
    }
    if (
      body.error.code !== 'client-outdated' &&
      (refused !== undefined || OLDER_CLI_CODES.has(String(body.error.code)))
    )
      io.err(`${olderCliHint()}\n`);
    if (
      tool === 'skills' &&
      (body.error.code === 'url-not-allowed' ||
        readPublicApiRefusal(body.error.data)?.reason === 'url_not_allowed')
    )
      io.err(`${GLOBAL_SKILL_IMPORT_HINT}\n`);
  } else if (tool === 'exec' && object(body.duplicateOf)) {
    summary(
      `Already applied at ${String(body.duplicateOf.committedAt)} (${count(body.duplicateOf.files)} files; ${count(body.duplicateOf.changedSince)} changed since). Nothing ran. Use --rerun only to execute this command again explicitly.`,
    );
  } else if (tool === 'exec' && Array.isArray(body.wrote) && body.wrote.length > 0) {
    summary(execChangeSummary(body.wrote));
  }
  if (!json && tool === 'exec') {
    for (const line of execAdvisoryLines(body)) summary(line);
  }
  for (const file of failedDownloads)
    summary(`Could not download ${String(file.path)}: ${String(file.downloadError)}`);
  return code;
}
