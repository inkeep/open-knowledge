import { elementFacts, keystrokeKind } from '@inkeep/openknowledge-core/recording-input-log';
import { isMacOS } from '@tiptap/core';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { scrollSuppressionHolder } from '@/editor/scroll-restore-coordination';
import { matchingShortcutId } from '../keyboard-shortcuts';
import {
  type ClipboardCommand,
  describeStack,
  type ElementFacts,
  type FindBarFacts,
  type KeyFacts,
  type KeyInputFacts,
  type LastInput,
  type ScrollGeometry,
  type ScrollTarget,
  type ScrollWriter,
} from './diagnostic-entry';
import {
  documentNames,
  flushLocalDiagnostics,
  isLocalDiagnosticRecording,
  onLocalDiagnosticsCleared,
  recordLocalDiagnostic,
} from './recorder';
import { isScrollClaimed } from './scroll-claims';

const INPUT_QUIET_MS = 500;
const GESTURE_IDLE_MS = 150;
const WRITER_REACH_MS = 250;
const PAGE_KEYS: ReadonlySet<string> = new Set(['Home', 'End', 'PageUp', 'PageDown']);
const ARROW_KEYS: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);
const FIND_KEYS: ReadonlySet<string> = new Set(['f', 'g']);
const ACTIVITY_HOST = 'data-ok-activity-host';
const FIND_BAR = '[data-testid="find-replace-bar"]';

type Input =
  | { readonly type: 'wheel' | 'pointer' | 'touch'; readonly at: number }
  | ({ readonly type: 'key'; readonly at: number } & KeyInputFacts);

interface Gesture {
  readonly from: number;
  readonly generation: number;
  readonly startedAt: number;
  readonly startedAtEpoch: number;
  timer: ReturnType<typeof setTimeout>;
}

interface ScrollState extends ScrollGeometry {
  gesture: Gesture | null;
}

interface ScrollWrite {
  readonly method: string;
  readonly at: number;
  readonly trace: Error;
}

// precedent #project-scope-as-one-unit app-wide: the person's most recent input on this page, which tells a scroll they caused from one nothing asked for.
let lastInput: Input | null = null;
// precedent #project-scope-as-one-unit app-wide: the last programmatic write to each scroll container and its call stack, kept so a jump names its writer.
const writes = new WeakMap<Element, ScrollWrite>();
// precedent #project-scope-as-one-unit app-wide: the last scrollIntoView call on this page, whose scrolled ancestor is not known when it is made.
let lastIntoView: ScrollWrite | null = null;

function combinationOf(event: KeyboardEvent): string {
  return [
    event.metaKey ? 'Meta' : null,
    event.ctrlKey ? 'Control' : null,
    event.altKey ? 'Alt' : null,
    event.shiftKey ? 'Shift' : null,
    event.key,
  ]
    .filter((part) => part !== null)
    .join('+');
}

export function describeKey(event: KeyboardEvent, mac: boolean = isMacOS()): KeyFacts | null {
  const kind = keystrokeKind(event);
  if (kind === 'unusable' || kind === 'typed') return null;
  const shortcut = matchingShortcutId(event, mac ? 'mac' : 'windowsLinux');
  if (shortcut !== null) return { shortcut };
  if (
    PAGE_KEYS.has(event.key) ||
    (ARROW_KEYS.has(event.key) && (event.metaKey || event.ctrlKey || event.altKey)) ||
    (FIND_KEYS.has(event.key.toLowerCase()) && (event.metaKey || event.ctrlKey))
  )
    return { combination: combinationOf(event) };
  return null;
}

function namedKeyFacts(event: KeyboardEvent): KeyInputFacts {
  return keystrokeKind(event) === 'named' ? { key: event.key } : {};
}

function scrollTarget(element: Element): ScrollTarget {
  if (element === document.scrollingElement) return { kind: 'page' };
  if (!element.classList.contains(DOCUMENT_SCROLL_HOST_CLASS))
    return { kind: 'element', ...elementFacts(element) };
  const documentPath = element.closest(`[${ACTIVITY_HOST}]`)?.getAttribute(ACTIVITY_HOST);
  return documentPath == null
    ? { kind: 'editor' }
    : { kind: 'editor', doc: documentNames.id(documentPath) };
}

function geometryOf(element: Element): ScrollGeometry {
  return { top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight };
}

function findBar(): FindBarFacts {
  const bar = document.querySelector<HTMLElement>(FIND_BAR);
  if (bar === null) return { open: false };
  return {
    open: true,
    current: Number(bar.dataset.findCurrent ?? 0),
    total: Number(bar.dataset.findTotal ?? 0),
  };
}

function focusedFacts(): ElementFacts | null {
  const focused = document.activeElement;
  return focused === null || focused === document.body ? null : elementFacts(focused);
}

function describeInput(now: number): LastInput | null {
  if (lastInput === null) return null;
  const { at, ...input } = lastInput;
  return { ...input, ago: Math.round(now - at) };
}

function notePointerInput(type: 'wheel' | 'pointer' | 'touch'): void {
  lastInput = { type, at: performance.now() };
}

function noteKeyInput(facts: KeyInputFacts): void {
  lastInput = { type: 'key', at: performance.now(), ...facts };
}

function movesThePage(input: Input): boolean {
  return input.type === 'key' ? input.combination !== undefined : input.type !== 'pointer';
}

function writerOf(element: Element, now: number): ScrollWrite | null {
  const candidates = [writes.get(element), lastIntoView].filter(
    (write): write is ScrollWrite => write !== undefined && write !== null,
  );
  const newest = candidates.reduce<ScrollWrite | null>(
    (best, write) => (best === null || write.at > best.at ? write : best),
    null,
  );
  return newest !== null && now - newest.at <= WRITER_REACH_MS ? newest : null;
}

function callerStack(trace: Error): string | undefined {
  const lines = trace.stack?.split('\n');
  if (lines === undefined) return undefined;
  return lines.slice(2).join('\n');
}

function isUnclaimedDrop(
  element: Element,
  before: ScrollGeometry,
  after: ScrollGeometry,
  now: number,
): boolean {
  const dropped = before.top - after.top;
  const jumped =
    (after.top === 0 && before.top > 0) || dropped > Math.max(before.client, after.client);
  if (!jumped) return false;
  if (
    lastInput !== null &&
    now - lastInput.at < INPUT_QUIET_MS &&
    (movesThePage(lastInput) || writerOf(element, now) === null)
  )
    return false;
  if (isScrollClaimed(element, now)) return false;
  const documentPath = element.closest(`[${ACTIVITY_HOST}]`)?.getAttribute(ACTIVITY_HOST);
  return documentPath == null || scrollSuppressionHolder(documentPath) === null;
}

function recordJump(
  element: Element,
  before: ScrollGeometry,
  after: ScrollGeometry,
  now: number,
): void {
  const write = writerOf(element, now);
  const writer: ScrollWriter | null =
    write === null ? null : { method: write.method, ago: Math.round(now - write.at) };
  const stack = write === null ? undefined : callerStack(write.trace);
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'jump',
    target: scrollTarget(element),
    before,
    after,
    lastInput: describeInput(now),
    find: findBar(),
    focused: focusedFacts(),
    writer,
    ...(stack === undefined ? {} : { stack: describeStack(stack, documentNames) }),
  });
}

function recordScrolling(): () => void {
  const states = new WeakMap<Element, ScrollState>();
  let generation = 0;
  const invalidateGestures = () => {
    generation += 1;
  };
  const stopFollowingClears = onLocalDiagnosticsCleared(invalidateGestures);

  function endGesture(element: Element, state: ScrollState): void {
    const gesture = state.gesture;
    state.gesture = null;
    if (gesture === null || gesture.generation !== generation || !isLocalDiagnosticRecording())
      return;
    if (Math.abs(state.top - gesture.from) < 1) return;
    recordLocalDiagnostic({
      at: gesture.startedAtEpoch,
      kind: 'scroll',
      target: scrollTarget(element),
      from: gesture.from,
      to: state.top,
      height: state.height,
      duration: Math.round(performance.now() - gesture.startedAt),
    });
  }

  function continueGesture(element: Element, state: ScrollState, from: number, now: number): void {
    const gesture = state.gesture;
    if (gesture !== null) clearTimeout(gesture.timer);
    const timer = setTimeout(() => endGesture(element, state), GESTURE_IDLE_MS);
    if (gesture !== null && gesture.generation === generation) {
      gesture.timer = timer;
      return;
    }
    state.gesture = { from, generation, startedAt: now, startedAtEpoch: Date.now(), timer };
  }

  const onScroll = (event: Event) => {
    if (!isLocalDiagnosticRecording()) return;
    const element = event.target === document ? document.scrollingElement : event.target;
    if (!(element instanceof Element)) return;
    const now = performance.now();
    const after = geometryOf(element);
    const state: ScrollState = states.get(element) ?? { ...after, top: 0, gesture: null };
    states.set(element, state);
    const before: ScrollGeometry = { top: state.top, height: state.height, client: state.client };
    if (isUnclaimedDrop(element, before, after, now)) recordJump(element, before, after, now);
    continueGesture(element, state, before.top, now);
    Object.assign(state, after);
  };
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return () => {
    document.removeEventListener('scroll', onScroll, { capture: true });
    stopFollowingClears();
    invalidateGestures();
  };
}

function targetTop(element: Element, args: readonly unknown[]): number | undefined {
  const [first, second] = args;
  if (typeof first === 'number') return typeof second === 'number' ? second : undefined;
  if (typeof first === 'object' && first !== null) {
    const top: unknown = Reflect.get(first, 'top');
    return typeof top === 'number' ? top : element.scrollTop;
  }
  return undefined;
}

function scrollByDelta(args: readonly unknown[]): number | undefined {
  const [first, second] = args;
  if (typeof first === 'number') return typeof second === 'number' ? second : undefined;
  if (typeof first === 'object' && first !== null) {
    const top: unknown = Reflect.get(first, 'top');
    return typeof top === 'number' ? top : 0;
  }
  return undefined;
}

export function rememberScrollWrite(element: Element, method: string, trace: Error): void {
  writes.set(element, { method, at: performance.now(), trace });
}

function trackScrollWriters(): () => void {
  const prototype = Element.prototype;
  const scrollTop = Object.getOwnPropertyDescriptor(prototype, 'scrollTop');
  const originals = {
    scrollTo: prototype.scrollTo,
    scroll: prototype.scroll,
    scrollBy: prototype.scrollBy,
    scrollIntoView: prototype.scrollIntoView,
  };
  const setScrollTop = scrollTop?.set;
  if (scrollTop !== undefined && setScrollTop !== undefined)
    Object.defineProperty(prototype, 'scrollTop', {
      ...scrollTop,
      set(this: Element, value: number) {
        if (isLocalDiagnosticRecording() && Number(value) < this.scrollTop)
          rememberScrollWrite(this, 'scrollTop', new Error('scrollTop'));
        setScrollTop.call(this, value);
      },
    });
  prototype.scrollTo = function scrollTo(this: Element, ...args: unknown[]) {
    const top = targetTop(this, args);
    if (isLocalDiagnosticRecording() && top !== undefined && top < this.scrollTop)
      rememberScrollWrite(this, 'scrollTo', new Error('scrollTo'));
    return Reflect.apply(originals.scrollTo, this, args);
  } as Element['scrollTo'];
  prototype.scroll = function scroll(this: Element, ...args: unknown[]) {
    const top = targetTop(this, args);
    if (isLocalDiagnosticRecording() && top !== undefined && top < this.scrollTop)
      rememberScrollWrite(this, 'scroll', new Error('scroll'));
    return Reflect.apply(originals.scroll, this, args);
  } as Element['scroll'];
  prototype.scrollBy = function scrollBy(this: Element, ...args: unknown[]) {
    const delta = scrollByDelta(args);
    if (isLocalDiagnosticRecording() && delta !== undefined && delta < 0)
      rememberScrollWrite(this, 'scrollBy', new Error('scrollBy'));
    return Reflect.apply(originals.scrollBy, this, args);
  } as Element['scrollBy'];
  prototype.scrollIntoView = function scrollIntoView(this: Element, ...args: unknown[]) {
    if (isLocalDiagnosticRecording())
      lastIntoView = {
        method: 'scrollIntoView',
        at: performance.now(),
        trace: new Error('scrollIntoView'),
      };
    return Reflect.apply(originals.scrollIntoView, this, args);
  } as Element['scrollIntoView'];
  return () => {
    if (scrollTop !== undefined) Object.defineProperty(prototype, 'scrollTop', scrollTop);
    Object.assign(prototype, originals);
    lastIntoView = null;
  };
}

function recordKeys(mac: boolean): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isLocalDiagnosticRecording() || keystrokeKind(event) === 'unusable') return;
    const facts = describeKey(event, mac);
    noteKeyInput(facts ?? namedKeyFacts(event));
    if (facts === null) return;
    recordLocalDiagnostic(
      facts.shortcut !== undefined
        ? { at: Date.now(), kind: 'shortcut', shortcut: facts.shortcut }
        : { at: Date.now(), kind: 'key', combination: facts.combination },
    );
  };
  window.addEventListener('keydown', onKeyDown, true);
  return () => window.removeEventListener('keydown', onKeyDown, true);
}

function recordPointers(): () => void {
  const onWheel = () => notePointerInput('wheel');
  const onPointerDown = () => notePointerInput('pointer');
  const onTouchStart = () => notePointerInput('touch');
  const onClick = (event: MouseEvent) => {
    if (!isLocalDiagnosticRecording()) return;
    if (!(event.target instanceof Element)) return;
    recordLocalDiagnostic({ at: Date.now(), kind: 'click', ...elementFacts(event.target) });
    void flushLocalDiagnostics();
  };
  window.addEventListener('wheel', onWheel, { capture: true, passive: true });
  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  window.addEventListener('click', onClick, true);
  return () => {
    window.removeEventListener('wheel', onWheel, { capture: true });
    window.removeEventListener('pointerdown', onPointerDown, { capture: true });
    window.removeEventListener('touchstart', onTouchStart, { capture: true });
    window.removeEventListener('click', onClick, true);
  };
}

function recordClipboardCommands(): () => void {
  const commands: readonly ClipboardCommand[] = ['copy', 'cut', 'paste'];
  const listeners = commands.map((command) => {
    const listener = () => {
      if (isLocalDiagnosticRecording())
        recordLocalDiagnostic({ at: Date.now(), kind: 'command', command });
    };
    window.addEventListener(command, listener, true);
    return () => window.removeEventListener(command, listener, true);
  });
  return () => {
    for (const stop of listeners) stop();
  };
}

function recordWindowFocus(): () => void {
  const listeners = (['focus', 'blur'] as const).map((event) => {
    const listener = () => {
      if (!isLocalDiagnosticRecording()) return;
      recordLocalDiagnostic({ at: Date.now(), kind: 'window', event });
      void flushLocalDiagnostics();
    };
    window.addEventListener(event, listener);
    return () => window.removeEventListener(event, listener);
  });
  return () => {
    for (const stop of listeners) stop();
  };
}

export function recordInteractions(): () => void {
  const stops = [
    recordKeys(isMacOS()),
    recordPointers(),
    recordWindowFocus(),
    recordClipboardCommands(),
    recordScrolling(),
    trackScrollWriters(),
  ];
  return () => {
    for (const stop of stops.reverse()) stop();
    lastInput = null;
  };
}
