export const RECORDING_INPUT_LOG_FORMAT = 'ok-recording-input/1';

export interface RecordingElementFacts {
  readonly tag: string;
  readonly role?: string;
  readonly component?: string;
}

export type RecordingClipboardCommand = 'copy' | 'cut' | 'paste';

export type RecordingPointer = 'mouse' | 'pen' | 'touch';

export type RecordingInputEntry =
  | { readonly at: number; readonly kind: 'typed'; readonly count: number; readonly until: number }
  | {
      readonly at: number;
      readonly kind: 'key';
      readonly key: string;
      readonly shortcut?: string;
      readonly count?: number;
    }
  | ({
      readonly at: number;
      readonly kind: 'click';
      readonly button: number;
      readonly pointer?: RecordingPointer;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    } & RecordingElementFacts)
  | { readonly at: number; readonly kind: 'command'; readonly command: RecordingClipboardCommand };

export interface RecordingInputLog {
  readonly format: typeof RECORDING_INPUT_LOG_FORMAT;
  readonly startedAt: number;
  readonly omittedEntries: number;
  readonly entries: readonly RecordingInputEntry[];
}

type Mutable<T> = T extends unknown ? { -readonly [Field in keyof T]: T[Field] } : never;

type MutableEntry = Mutable<RecordingInputEntry>;

export type KeystrokeKind = 'unusable' | 'typed' | 'named' | 'chord';

export interface RecordingInputLogHandle {
  stop(): RecordingInputLog;
}

export interface RecordingInputLogOptions {
  readonly startedAt: number;
  readonly now: () => number;
  readonly maxBytes: number;
  readonly keystrokeKind: (event: KeyboardEvent) => KeystrokeKind;
  readonly elementFacts: (element: Element) => RecordingElementFacts;
  readonly shortcutId?: (event: KeyboardEvent) => string | null;
}

/**
 * STOP: the cloud diagnostics client embeds this with `Function.prototype.toString()`, so it may
 * reference nothing outside its own body.
 */
export function keystrokeKind(event: KeyboardEvent): KeystrokeKind {
  const key: unknown = event.key;
  if (typeof key !== 'string' || key.length === 0) return 'unusable';
  if (event.isComposing || key === 'Process') return 'typed';
  if (key !== 'Dead' && key !== 'Unidentified' && /^[A-Z][A-Za-z0-9]+$/.test(key)) return 'named';
  if (event.getModifierState('AltGraph')) return 'typed';
  return event.metaKey || event.ctrlKey ? 'chord' : 'typed';
}

/**
 * STOP: the cloud diagnostics client embeds this with `Function.prototype.toString()`, so it may
 * reference nothing outside its own body.
 */
export function elementFacts(element: Element): RecordingElementFacts {
  const token = /^[a-z][a-z0-9-]{0,47}$/;
  const tag = element.tagName.toLowerCase();
  const role = element.closest('[role]')?.getAttribute('role');
  const component = element.closest('[data-slot]')?.getAttribute('data-slot');
  return {
    tag: token.test(tag) ? tag : 'element',
    ...(role != null && token.test(role) ? { role } : {}),
    ...(component != null && token.test(component) ? { component } : {}),
  };
}

/**
 * STOP: the cloud diagnostics client embeds this with `Function.prototype.toString()`, so it may
 * reference nothing outside its own body, and every inner helper must be an object-literal
 * method, for the reason `startScreenRecording` gives.
 */
export function startRecordingInputLog(options: RecordingInputLogOptions): RecordingInputLogHandle {
  const modifierKeys = new Set([
    'Alt',
    'AltGraph',
    'CapsLock',
    'Control',
    'Fn',
    'FnLock',
    'Hyper',
    'Meta',
    'NumLock',
    'ScrollLock',
    'Shift',
    'Super',
    'Symbol',
    'SymbolLock',
  ]);
  const encoder = new TextEncoder();
  const entries: MutableEntry[] = [];
  const sizes: number[] = [];
  const reserved = encoder.encode(
    JSON.stringify({
      format: 'ok-recording-input/1',
      startedAt: options.startedAt,
      omittedEntries: Number.MAX_SAFE_INTEGER,
      entries: [],
    }),
  ).byteLength;
  let bytes = 0;
  let omitted = 0;
  let finished: RecordingInputLog | null = null;
  const log = {
    offset() {
      return Math.max(0, Math.round(options.now() - options.startedAt));
    },
    sizeOf(entry: MutableEntry) {
      return encoder.encode(JSON.stringify(entry)).byteLength + 1;
    },
    push(entry: MutableEntry) {
      const size = log.sizeOf(entry);
      entries.push(entry);
      sizes.push(size);
      bytes += size;
      log.trim();
    },
    grewLast() {
      const last = entries.length - 1;
      const entry = entries[last];
      if (entry === undefined) return;
      const size = log.sizeOf(entry);
      bytes += size - (sizes[last] ?? 0);
      sizes[last] = size;
      log.trim();
    },
    trim() {
      while (entries.length > 0 && reserved + bytes > options.maxBytes) {
        entries.shift();
        bytes -= sizes.shift() ?? 0;
        omitted += 1;
      }
    },
    origin(event: Event): Element | null {
      const first: unknown = event.composedPath()[0] ?? event.target;
      return typeof first === 'object' &&
        first !== null &&
        typeof Reflect.get(first, 'closest') === 'function'
        ? (first as Element)
        : null;
    },
    secret(event: Event) {
      const element = log.origin(event);
      if (element === null) return false;
      if (
        element.localName === 'input' &&
        element.getAttribute('type')?.toLowerCase() === 'password'
      )
        return true;
      return (element.getAttribute('autocomplete') ?? '').toLowerCase().includes('password');
    },
    keydown(event: KeyboardEvent) {
      const kind = options.keystrokeKind(event);
      if (kind === 'unusable' || log.secret(event) || modifierKeys.has(event.key)) return;
      const at = log.offset();
      const last = entries.at(-1);
      if (kind === 'typed') {
        if (last?.kind === 'typed') {
          last.count += 1;
          last.until = at;
          log.grewLast();
          return;
        }
        log.push({ at, kind: 'typed', count: 1, until: at });
        return;
      }
      const key = [
        event.metaKey ? 'Meta' : null,
        event.ctrlKey ? 'Control' : null,
        event.altKey ? 'Alt' : null,
        event.shiftKey ? 'Shift' : null,
        event.key,
      ]
        .filter((part) => part !== null)
        .join('+')
        .slice(0, 64);
      const shortcut = options.shortcutId?.(event) ?? null;
      if (last?.kind === 'key' && last.key === key && (last.shortcut ?? null) === shortcut) {
        last.count = (last.count ?? 1) + 1;
        log.grewLast();
        return;
      }
      log.push({ at, kind: 'key', key, ...(shortcut === null ? {} : { shortcut }) });
    },
    pointerdown(event: PointerEvent) {
      const element = log.origin(event);
      if (element === null) return;
      const type = event.pointerType;
      log.push({
        at: log.offset(),
        kind: 'click',
        button: event.button,
        ...(type === 'mouse' || type === 'pen' || type === 'touch' ? { pointer: type } : {}),
        x: Math.round(event.clientX),
        y: Math.round(event.clientY),
        width: Math.round(window.innerWidth),
        height: Math.round(window.innerHeight),
        ...options.elementFacts(element),
      });
    },
    clipboard(event: ClipboardEvent) {
      const command = event.type;
      if (log.secret(event) || (command !== 'copy' && command !== 'cut' && command !== 'paste'))
        return;
      log.push({ at: log.offset(), kind: 'command', command });
    },
  };
  window.addEventListener('keydown', log.keydown, true);
  window.addEventListener('pointerdown', log.pointerdown, true);
  window.addEventListener('copy', log.clipboard, true);
  window.addEventListener('cut', log.clipboard, true);
  window.addEventListener('paste', log.clipboard, true);
  return {
    stop() {
      if (finished !== null) return finished;
      window.removeEventListener('keydown', log.keydown, true);
      window.removeEventListener('pointerdown', log.pointerdown, true);
      window.removeEventListener('copy', log.clipboard, true);
      window.removeEventListener('cut', log.clipboard, true);
      window.removeEventListener('paste', log.clipboard, true);
      finished = {
        format: 'ok-recording-input/1',
        startedAt: options.startedAt,
        omittedEntries: omitted,
        entries: entries.map((entry) => ({ ...entry })),
      };
      return finished;
    },
  };
}
