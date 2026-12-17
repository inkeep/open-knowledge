import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseStructuredConsoleMessage } from '@inkeep/openknowledge-core/logging/renderer-log';
import { scrubSecrets } from '@inkeep/openknowledge-core/logging/secret-scrub';
import type {
  RecordingClipboardCommand as ClipboardCommand,
  RecordingElementFacts as ElementFacts,
} from '@inkeep/openknowledge-core/recording-input-log';
import { type CloudDiagnosticRoute, cloudRoute } from './cloud-route';

export type { ClipboardCommand, ElementFacts };

export const LOCAL_DIAGNOSTIC_EXPORT_FORMAT = 'openknowledge-local-diagnostics';

export type DiagnosticValue = string | number | boolean | null;

export type DiagnosticDocumentId = string & { readonly __brand: 'DiagnosticDocumentId' };

export interface DocumentNames {
  id(documentPath: string): DiagnosticDocumentId;
  redact(text: string): string;
}

export type ConsoleLevel = 'debug' | 'log' | 'info' | 'warn' | 'error';

export type EditorKind = 'wysiwyg' | 'source';

export type EditOperation = 'insert' | 'delete' | 'replace' | 'format' | 'other';

export type CollaborationEvent =
  | 'status'
  | 'synced'
  | 'refused'
  | 'retry'
  | 'suspend'
  | 'resume'
  | 'suspend-deferred';

export type MdxFallbackFacts =
  | {
      readonly event: 'auto-convert';
      readonly cause: 'unregistered' | 'render-error';
      readonly attempt: number;
      readonly pos: number;
      readonly size: number;
      readonly replacementSize: number;
      readonly sourceHash: string;
      readonly selectionInside: boolean;
      readonly editorFocused: boolean;
    }
  | {
      readonly event: 'upgrade';
      readonly pos: number;
      readonly size: number;
      readonly replacement: string;
      readonly replacementSize: number;
      readonly sourceHash: string;
      readonly bytesPreserved: boolean;
      readonly selectionInside: boolean;
      readonly editorFocused: boolean;
    }
  | {
      readonly event: 'edit-dropped';
      readonly reason: 'unpositioned' | 'unmounted' | 'missing';
      readonly chars: number;
    }
  | {
      readonly event: 'edit-dropped';
      readonly reason: 'replaced';
      readonly pos: number;
      readonly found: string;
      readonly chars: number;
    };

export type AgentSendOutcome =
  | 'sent'
  | 'forwarded'
  | 'not-sent'
  | 'held'
  | 'hold-withdrawn'
  | 'hold-dropped'
  | 'uploads-pending'
  | 'duplicate'
  | 'attachments-failed'
  | 'unavailable'
  | 'empty'
  | 'failed';

export type AgentSendFacts =
  | {
      readonly composer: 'thread';
      readonly outcome: AgentSendOutcome;
      readonly status: ThreadStatus;
      readonly archived: boolean;
    }
  | { readonly composer: 'launcher'; readonly outcome: AgentSendOutcome };

export type NavigationKind = NavigationTimingType | 'unknown';

export type LifecycleFacts =
  | { readonly event: 'visible' | 'hidden' | 'freeze' | 'resume' | 'restored' }
  | { readonly event: 'pagehide'; readonly persisted: boolean }
  | {
      readonly event: 'started';
      readonly navigation: NavigationKind;
      readonly wasDiscarded?: boolean;
    }
  | {
      readonly event: 'previous-page-ended-uncleanly';
      readonly previousPage: number;
      readonly startedAt: number;
      readonly lastSeenAt: number;
      readonly frozenAt?: number;
      readonly lastJsHeapUsed?: number;
      readonly lastFind?: LastFindFacts;
    };

export interface FindScanFacts {
  readonly queryLength: number;
  readonly docSize: number;
}

export interface LastFindFacts extends FindScanFacts {
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly matches?: number;
}

export interface JsHeapFacts {
  readonly used: number;
  readonly total: number;
  readonly limit: number;
}

export type LocalDiagnosticEntry =
  | {
      readonly at: number;
      readonly kind: 'log';
      readonly level: ConsoleLevel;
      readonly message: string;
      readonly stack?: string;
      readonly fields?: Readonly<Record<string, DiagnosticValue>>;
    }
  | {
      readonly at: number;
      readonly kind: 'error' | 'rejection';
      readonly message: string;
      readonly stack?: string;
    }
  | {
      readonly at: number;
      readonly kind: 'connection';
      readonly phase: 'open';
      readonly traceId: string;
    }
  | {
      readonly at: number;
      readonly kind: 'connection';
      readonly phase: 'close';
      readonly traceId: string;
      readonly code?: number;
    }
  | {
      readonly at: number;
      readonly kind: 'collaboration';
      readonly event: CollaborationEvent;
      readonly doc?: DiagnosticDocumentId;
      readonly detail?: Readonly<Record<string, DiagnosticValue>>;
    }
  | {
      readonly at: number;
      readonly kind: 'edit';
      readonly editor: EditorKind;
      readonly doc: DiagnosticDocumentId;
      readonly origin: 'user' | 'other';
      readonly op: EditOperation;
      readonly pos: number;
      readonly length: number;
      readonly inserted: number;
      readonly steps: number;
    }
  | { readonly at: number; readonly kind: 'long-task'; readonly duration: number }
  | {
      readonly at: number;
      readonly kind: 'input';
      readonly event: string;
      readonly duration: number;
      readonly delay: number;
      readonly processing: number;
    }
  | {
      readonly at: number;
      readonly kind: 'fetch';
      readonly route: CloudDiagnosticRoute;
      readonly status: number;
      readonly duration: number;
    }
  | {
      readonly at: number;
      readonly kind: 'page';
      readonly route: CloudDiagnosticRoute;
      readonly screen?: string;
    }
  | {
      readonly at: number;
      readonly kind: 'mark';
      readonly name: string;
      readonly duration: number;
      readonly props?: Readonly<Record<string, DiagnosticValue>>;
    }
  | { readonly at: number; readonly kind: 'shortcut'; readonly shortcut: string }
  | { readonly at: number; readonly kind: 'key'; readonly combination: string }
  | { readonly at: number; readonly kind: 'command'; readonly command: ClipboardCommand }
  | ({ readonly at: number; readonly kind: 'click' } & ElementFacts)
  | { readonly at: number; readonly kind: 'window'; readonly event: 'focus' | 'blur' }
  | ({ readonly at: number; readonly kind: 'lifecycle'; readonly page: number } & LifecycleFacts)
  | {
      readonly at: number;
      readonly kind: 'memory';
      readonly page: number;
      readonly domElements: number;
      readonly cachedVisualEditors: number;
      readonly cachedSourceEditors: number;
      readonly jsHeap?: JsHeapFacts;
    }
  | {
      readonly at: number;
      readonly kind: 'scroll';
      readonly target: ScrollTarget;
      readonly from: number;
      readonly to: number;
      readonly height: number;
      readonly duration: number;
    }
  | {
      readonly at: number;
      readonly kind: 'jump';
      readonly target: ScrollTarget;
      readonly before: ScrollGeometry;
      readonly after: ScrollGeometry;
      readonly lastInput: LastInput | null;
      readonly find: FindBarFacts;
      readonly focused: ElementFacts | null;
      readonly writer: ScrollWriter | null;
      readonly stack?: string;
    }
  | {
      readonly at: number;
      readonly kind: 'remote-updates';
      readonly doc: DiagnosticDocumentId;
      readonly updates: number;
      readonly bytes: number;
    }
  | {
      readonly at: number;
      readonly kind: 'remote-change';
      readonly doc: DiagnosticDocumentId;
      readonly sizeBefore: number;
      readonly sizeAfter: number;
      readonly from: number;
      readonly to: number;
      readonly aboveViewport: boolean;
      readonly scrollBefore: number;
      readonly scrollAfter: number;
    }
  | ({
      readonly at: number;
      readonly kind: 'mdx-fallback';
      readonly doc?: DiagnosticDocumentId;
    } & MdxFallbackFacts)
  | ({ readonly at: number; readonly kind: 'agent-send' } & AgentSendFacts);

export type ScrollTarget =
  | { readonly kind: 'editor'; readonly doc?: DiagnosticDocumentId }
  | ({ readonly kind: 'element' } & ElementFacts)
  | { readonly kind: 'page' };

export interface ScrollGeometry {
  readonly top: number;
  readonly height: number;
  readonly client: number;
}

export type KeyFacts =
  | { readonly shortcut: string; readonly combination?: never }
  | { readonly combination: string; readonly shortcut?: never };

export type KeyInputFacts =
  | (KeyFacts & { readonly key?: never })
  | { readonly key: string; readonly shortcut?: never; readonly combination?: never }
  | { readonly key?: never; readonly shortcut?: never; readonly combination?: never };

export type LastInput =
  | { readonly type: 'wheel' | 'pointer' | 'touch'; readonly ago: number }
  | ({ readonly type: 'key'; readonly ago: number } & KeyInputFacts);

export type FindBarFacts =
  | { readonly open: false }
  | { readonly open: true; readonly current: number; readonly total: number };

export interface ScrollWriter {
  readonly method: string;
  readonly ago: number;
}

export type RetentionTier = 'high-volume' | 'standard';

const RETENTION_TIER = {
  log: 'standard',
  error: 'standard',
  rejection: 'standard',
  connection: 'standard',
  collaboration: 'standard',
  edit: 'standard',
  'long-task': 'standard',
  input: 'standard',
  fetch: 'standard',
  page: 'standard',
  mark: 'standard',
  shortcut: 'high-volume',
  key: 'high-volume',
  command: 'high-volume',
  click: 'high-volume',
  window: 'standard',
  lifecycle: 'standard',
  memory: 'standard',
  scroll: 'high-volume',
  jump: 'standard',
  'remote-updates': 'standard',
  'remote-change': 'standard',
  'mdx-fallback': 'standard',
  'agent-send': 'standard',
} as const satisfies Record<LocalDiagnosticEntry['kind'], RetentionTier>;

export function isHighVolumeEntry(entry: LocalDiagnosticEntry): boolean {
  return RETENTION_TIER[entry.kind] === 'high-volume';
}

export const MESSAGE_CHARS = 2000;
const STACK_CHARS = 4000;
const TRUNCATED = '…[truncated]';

const OPERATIONAL_FIELD_KEYS: ReadonlySet<string> = new Set([
  'action',
  'cause',
  'code',
  'editor',
  'entry',
  'event',
  'kind',
  'level',
  'method',
  'mode',
  'origin',
  'outcome',
  'phase',
  'problemType',
  'read',
  'reason',
  'result',
  'route',
  'session',
  'source',
  'spanId',
  'state',
  'status',
  'traceId',
  'trigger',
  'uploadId',
]);

const OPERATIONAL_STRING = /^[\w.:/@-]{1,64}$/;

const FIELD_KEY = /^[A-Za-z_$][\w$.-]{0,63}$/;
const FIELDS_KEPT = 64;

const REDACTION_SLACK = 1024;
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const utf8 = new TextDecoder();

function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - TRUNCATED.length)}${TRUNCATED}`;
}

export function decodePercentRuns(text: string): string {
  return text.replace(PERCENT_RUN, (run) =>
    utf8.decode(Uint8Array.from(run.slice(1).split('%'), (hex) => Number.parseInt(hex, 16))),
  );
}

export function scannedTextLength(max: number): number {
  return max * 4 + REDACTION_SLACK;
}

function withheld(text: string, max: number, names: DocumentNames): string {
  const reach = scannedTextLength(max);
  if (text.length <= reach)
    return clipText(names.redact(scrubSecrets(decodePercentRuns(text))), max);
  const redacted = names.redact(scrubSecrets(decodePercentRuns(text.slice(0, reach))));
  const kept = redacted.slice(0, Math.max(0, redacted.length - REDACTION_SLACK));
  return `${kept.slice(0, max - TRUNCATED.length)}${TRUNCATED}`;
}

function isErrorLike(value: unknown): value is object {
  return (
    value instanceof Error ||
    (typeof value === 'object' &&
      value !== null &&
      typeof Reflect.get(value, 'message') === 'string' &&
      typeof Reflect.get(value, 'stack') === 'string')
  );
}

function describeShape(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[array:${value.length}]`;
  if (typeof value === 'string') return `[string:${value.length}]`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return `[${typeof value}]`;
}

export function describeError(
  reason: unknown,
  names: DocumentNames,
): { message: string; stack?: string } {
  if (!isErrorLike(reason))
    return {
      message:
        typeof reason === 'string' ? withheld(reason, MESSAGE_CHARS, names) : describeShape(reason),
    };
  return describeErrorFields(reason, names);
}

function describeErrorFields(
  reason: object,
  names: DocumentNames,
): { message: string; stack?: string } {
  const name = Reflect.get(reason, 'name');
  const stack = Reflect.get(reason, 'stack');
  const text = Reflect.get(reason, 'message');
  const shownName = typeof name === 'string' ? name : 'Error';
  const message = typeof text === 'string' ? `${shownName}: ${text}` : shownName;
  return {
    message: withheld(message, MESSAGE_CHARS, names),
    ...(typeof stack === 'string' ? { stack: withheld(stack, STACK_CHARS, names) } : {}),
  };
}

function loggedErrorOf(fields: Readonly<Record<string, unknown>>): object | undefined {
  const value = fields.error;
  return typeof value === 'object' &&
    value !== null &&
    (typeof Reflect.get(value, 'message') === 'string' ||
      typeof Reflect.get(value, 'name') === 'string')
    ? value
    : undefined;
}

function withoutLoggedError(
  fields: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'error'));
}

export function describeStack(stack: string, names: DocumentNames): string {
  return withheld(stack, STACK_CHARS, names);
}

export function operationalFields(
  record: Readonly<Record<string, unknown>>,
  names: DocumentNames,
): Record<string, DiagnosticValue> {
  const fields: Record<string, DiagnosticValue> = {};
  let index = -1;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    index += 1;
    if (index >= FIELDS_KEPT) break;
    const value = record[key];
    if ((key === 'documentPath' || key === 'docName') && typeof value === 'string') {
      fields.doc = names.id(value);
      continue;
    }
    const shownKey = key.length <= REDACTION_SLACK ? names.redact(key) : '';
    const fieldKey = FIELD_KEY.test(shownKey) ? shownKey : `[key-${index}]`;
    if (typeof value === 'number' || typeof value === 'boolean' || value === null)
      fields[fieldKey] = value;
    else if (
      typeof value === 'string' &&
      OPERATIONAL_FIELD_KEYS.has(key) &&
      OPERATIONAL_STRING.test(value)
    )
      fields[fieldKey] = value;
    else fields[fieldKey] = describeShape(value);
  }
  return fields;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value) && !isErrorLike(value)
  );
}

export function describeConsoleCall(
  level: ConsoleLevel,
  args: readonly unknown[],
  at: number,
  names: DocumentNames,
): LocalDiagnosticEntry {
  const [first, ...rest] = args;
  const error = args.find(isErrorLike);
  const described = error === undefined ? undefined : describeError(error, names);
  const structured =
    typeof first === 'string' && first.length <= scannedTextLength(MESSAGE_CHARS)
      ? parseStructuredConsoleMessage(first)
      : null;
  const loggedError = structured === null ? undefined : loggedErrorOf(structured.fields);
  const logged = loggedError === undefined ? undefined : describeErrorFields(loggedError, names);
  const shown = (value: unknown) =>
    value === error && described !== undefined ? described.message : describeShape(value);
  const lead =
    structured !== null
      ? structured.event !== undefined && OPERATIONAL_STRING.test(structured.event)
        ? structured.event
        : '[structured]'
      : typeof first === 'string'
        ? withheld(first, MESSAGE_CHARS, names)
        : shown(first);
  const fieldSource =
    structured === null
      ? rest.find(isPlainRecord)
      : logged === undefined
        ? structured.fields
        : withoutLoggedError(structured.fields);
  const stack = described?.stack ?? logged?.stack;
  return {
    at,
    kind: 'log',
    level,
    message: clipText(
      [lead, ...(logged === undefined ? [] : [logged.message]), ...rest.map(shown)].join(' '),
      MESSAGE_CHARS,
    ),
    ...(stack === undefined ? {} : { stack }),
    ...(fieldSource === undefined ? {} : { fields: operationalFields(fieldSource, names) }),
  };
}

export function requestRoute(url: string, pageOrigin: string): CloudDiagnosticRoute {
  const parsed = URL.parse(url, pageOrigin);
  return parsed === null || parsed.origin !== pageOrigin ? '/other' : cloudRoute(parsed.pathname);
}
