import type { Collaborator, SocketId } from '@excalidraw/excalidraw/types';
import {
  isWatcherAwarenessState,
  WATCHER_AWARENESS_STATE,
} from '@inkeep/openknowledge-core/types/awareness';
import type { Awareness } from 'y-protocols/awareness';
import { createResizeThrottle } from '@/components/terminal-resize-throttle';

export const BOARD_PRESENCE_INTERVAL_MS = 33;
export const BOARD_ACTIVITY_INTERVAL_MS = 50;
export const MAX_POINTER_GLIDE_MS = 100;

type PointerButton = 'up' | 'down';

export type SceneBounds = readonly [number, number, number, number];

export interface BoardPointer {
  readonly x: number;
  readonly y: number;
  readonly tool: 'pointer' | 'laser';
}

interface BoardPresence {
  readonly pointer: BoardPointer | null;
  readonly button: PointerButton;
  readonly selectedElementIds: readonly string[];
  readonly viewport: SceneBounds | null;
}

export interface FrameScheduler {
  now(): number;
  request(draw: () => void): number;
  cancel(handle: number): void;
}

const animationFrames: FrameScheduler = {
  now: () => performance.now(),
  request: (draw) => requestAnimationFrame(draw),
  cancel: (handle) => cancelAnimationFrame(handle),
};

interface PointerGlide {
  readonly from: BoardPointer;
  readonly to: BoardPointer;
  readonly start: number;
  readonly duration: number;
}

export interface BoardPresencePublisher {
  movePointer(pointer: BoardPointer, button: PointerButton): void;
  leaveCanvas(): void;
  select(elementIds: readonly string[]): boolean;
  publishViewport(bounds: SceneBounds | null): void;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function pointerOf(value: unknown): BoardPointer | undefined {
  if (!isRecord(value) || !isFiniteNumber(value.x) || !isFiniteNumber(value.y)) return undefined;
  return { x: value.x, y: value.y, tool: value.tool === 'laser' ? 'laser' : 'pointer' };
}

function boundsOf(value: unknown): SceneBounds | undefined {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(isFiniteNumber)) return undefined;
  const [minX, minY, maxX, maxY] = value;
  return maxX > minX && maxY > minY ? [minX, minY, maxX, maxY] : undefined;
}

function selectionOf(value: unknown): Collaborator['selectedElementIds'] {
  const ids = Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string')
    : [];
  return Object.fromEntries(ids.map((id) => [id, true] as const));
}

function socketIdOf(clientId: number): SocketId {
  return String(clientId) as SocketId;
}

export function boardCollaborators(
  states: ReadonlyMap<number, Record<string, unknown>>,
  localClientId: number,
): Map<SocketId, Collaborator> {
  const collaborators = new Map<SocketId, Collaborator>();
  for (const [clientId, state] of states) {
    if (clientId === localClientId || !isRecord(state.board)) continue;
    const user = isRecord(state.user) ? state.user : {};
    const pointer = pointerOf(state.board.pointer);
    const socketId = socketIdOf(clientId);
    collaborators.set(socketId, {
      socketId,
      id: textOf(user.principalId) ?? textOf(user.tabId),
      username: textOf(user.name),
      button: state.board.button === 'down' ? 'down' : 'up',
      selectedElementIds: selectionOf(state.board.selectedElementIds),
      ...(pointer === undefined ? {} : { pointer }),
    });
  }
  return collaborators;
}

function boardViewportOf(
  states: ReadonlyMap<number, Record<string, unknown>>,
  localClientId: number,
  tabId: string,
): SceneBounds | null {
  for (const [clientId, state] of states) {
    if (clientId === localClientId || !isRecord(state.user) || state.user.tabId !== tabId) continue;
    if (!isRecord(state.board)) continue;
    const bounds = boundsOf(state.board.viewport);
    if (bounds !== undefined) return bounds;
  }
  return null;
}

function hasPeer(
  awareness: Awareness,
  counts: (state: Record<string, unknown>) => boolean,
): boolean {
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId !== awareness.clientID && counts(state)) return true;
  }
  return false;
}

function hasBoardPeer(awareness: Awareness): boolean {
  return hasPeer(awareness, (state) => isRecord(state.board));
}

function hasPointerAudience(awareness: Awareness): boolean {
  return hasPeer(awareness, (state) => isRecord(state.board) || isWatcherAwarenessState(state));
}

// precedent #project-scope-as-one-unit app-wide: keyed by a board connection's awareness, so a project's entries go with its connections.
const boardWatchers = new WeakMap<Awareness, number>();

export function reconcileBoardWatcher(awareness: Awareness): void {
  const watched = (boardWatchers.get(awareness) ?? 0) > 0;
  if (watched === isWatcherAwarenessState(awareness.getLocalState())) return;
  awareness.setLocalState(watched ? { ...WATCHER_AWARENESS_STATE } : null);
}

export function watchBoard(awareness: Awareness): () => void {
  boardWatchers.set(awareness, (boardWatchers.get(awareness) ?? 0) + 1);
  reconcileBoardWatcher(awareness);
  return () => {
    boardWatchers.set(awareness, (boardWatchers.get(awareness) ?? 0) - 1);
    reconcileBoardWatcher(awareness);
  };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameBounds(a: SceneBounds | null, b: SceneBounds | null): boolean {
  if (a === null || b === null) return a === b;
  return a.every((value, index) => value === b[index]);
}

export function createBoardPresencePublisher(awareness: Awareness): BoardPresencePublisher {
  let presence: BoardPresence = {
    pointer: null,
    button: 'up',
    selectedElementIds: [],
    viewport: null,
  };
  let published: BoardPresence | null = null;
  const throttle = createResizeThrottle(() => {
    published = presence;
    awareness.setLocalStateField('board', presence);
  }, BOARD_PRESENCE_INTERVAL_MS);
  const update = (next: BoardPresence, audience: ((awareness: Awareness) => boolean) | null) => {
    presence = next;
    if (audience === null || audience(awareness)) throttle.request();
  };
  const catchUpNewPeer = (_changes: unknown, origin: unknown) => {
    if (origin !== 'local' && published !== presence && hasPointerAudience(awareness)) {
      throttle.request();
    }
  };

  throttle.request();
  awareness.on('change', catchUpNewPeer);
  return {
    movePointer(pointer, button) {
      update({ ...presence, pointer, button }, hasPointerAudience);
    },
    leaveCanvas() {
      if (presence.pointer === null) return;
      update({ ...presence, pointer: null, button: 'up' }, hasPointerAudience);
    },
    select(elementIds) {
      if (sameIds(elementIds, presence.selectedElementIds)) return false;
      update({ ...presence, selectedElementIds: elementIds }, null);
      return true;
    },
    publishViewport(bounds) {
      if (sameBounds(presence.viewport, bounds)) return;
      update({ ...presence, viewport: bounds }, hasBoardPeer);
    },
    dispose() {
      awareness.off('change', catchUpNewPeer);
      throttle.cancel();
      awareness.setLocalStateField('board', null);
    },
  };
}

function glidePosition(glide: PointerGlide, now: number): BoardPointer {
  const progress = glide.duration <= 0 ? 1 : Math.min(1, (now - glide.start) / glide.duration);
  return {
    x: glide.from.x + (glide.to.x - glide.from.x) * progress,
    y: glide.from.y + (glide.to.y - glide.from.y) * progress,
    tool: glide.to.tool,
  };
}

function samePoint(a: BoardPointer, b: BoardPointer): boolean {
  return a.x === b.x && a.y === b.y && a.tool === b.tool;
}

export function subscribeBoardCollaborators(
  awareness: Awareness,
  onCollaborators: (collaborators: Map<SocketId, Collaborator>) => void,
  frames: FrameScheduler = animationFrames,
): () => void {
  const glides = new Map<SocketId, PointerGlide>();
  let collaborators = new Map<SocketId, Collaborator>();
  let frame: number | undefined;
  let changed = true;

  const retarget = (now: number) => {
    const previous = collaborators;
    collaborators = boardCollaborators(awareness.getStates(), awareness.clientID);
    for (const socketId of glides.keys()) {
      if (collaborators.get(socketId)?.pointer === undefined) glides.delete(socketId);
    }
    for (const [socketId, { pointer, button }] of collaborators) {
      if (pointer === undefined) continue;
      const glide = glides.get(socketId);
      const before = previous.get(socketId);
      const pressedOrSwitched = before?.button !== button || before?.pointer?.tool !== pointer.tool;
      if (glide === undefined || pressedOrSwitched) {
        glides.set(socketId, { from: pointer, to: pointer, start: now, duration: 0 });
      } else if (!samePoint(glide.to, pointer)) {
        glides.set(socketId, {
          from: glidePosition(glide, now),
          to: pointer,
          start: now,
          duration: Math.min(now - glide.start, MAX_POINTER_GLIDE_MS),
        });
      }
    }
  };
  const draw = () => {
    frame = undefined;
    const now = frames.now();
    if (changed) retarget(now);
    changed = false;
    const shown = new Map<SocketId, Collaborator>();
    for (const [socketId, collaborator] of collaborators) {
      const glide = glides.get(socketId);
      shown.set(
        socketId,
        glide === undefined
          ? collaborator
          : { ...collaborator, pointer: glidePosition(glide, now) },
      );
    }
    onCollaborators(shown);
    for (const glide of glides.values()) {
      if (now < glide.start + glide.duration) {
        frame = frames.request(draw);
        return;
      }
    }
  };
  const onChange = (_changes: unknown, origin: unknown) => {
    if (origin === 'local') return;
    changed = true;
    frame ??= frames.request(draw);
  };
  draw();
  awareness.on('change', onChange);
  return () => {
    awareness.off('change', onChange);
    if (frame !== undefined) frames.cancel(frame);
  };
}

export function followBoardViewport(
  awareness: Awareness,
  tabId: string,
  applyViewport: (bounds: SceneBounds) => void,
): () => void {
  let applied: SceneBounds | null = null;
  const follow = () => {
    const bounds = boardViewportOf(awareness.getStates(), awareness.clientID, tabId);
    if (bounds === null || sameBounds(applied, bounds)) return;
    applied = bounds;
    applyViewport(bounds);
  };
  follow();
  awareness.on('change', follow);
  return () => awareness.off('change', follow);
}
