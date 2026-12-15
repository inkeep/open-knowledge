import type { Collaborator, SocketId } from '@excalidraw/excalidraw/types';
import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  BOARD_PRESENCE_INTERVAL_MS,
  boardCollaborators,
  createBoardPresencePublisher,
  type FrameScheduler,
  followBoardViewport,
  MAX_POINTER_GLIDE_MS,
  type SceneBounds,
  subscribeBoardCollaborators,
  watchBoard,
} from './excalidraw-presence.ts';

const ada: AwarenessUser = {
  type: 'human',
  name: 'Ada',
  color: '#e11d48',
  tabId: 'tab-ada',
  principalId: 'principal-ada',
};

const grace: AwarenessUser = { ...ada, name: 'Grace', tabId: 'tab-grace', principalId: 'grace' };

const created: Awareness[] = [];

function personOnBoard(user: AwarenessUser): Awareness {
  const awareness = new Awareness(new Y.Doc());
  awareness.setLocalState({ user, lastActiveAt: 1 });
  created.push(awareness);
  return awareness;
}

function relay(from: Awareness, to: Awareness): { count(): number } {
  let relayed = 0;
  from.on(
    'update',
    (
      { added, updated, removed }: Record<'added' | 'updated' | 'removed', number[]>,
      origin: unknown,
    ) => {
      if (origin === 'relay') return;
      relayed += 1;
      applyAwarenessUpdate(
        to,
        encodeAwarenessUpdate(from, [...added, ...updated, ...removed]),
        'relay',
      );
    },
  );
  return { count: () => relayed };
}

function relayBothWays(a: Awareness, b: Awareness): { fromA(): number } {
  const toB = relay(a, b);
  relay(b, a);
  return { fromA: toB.count };
}

interface FrameClock {
  readonly scheduler: FrameScheduler;
  tick(ms?: number): void;
  idle(): boolean;
}

function frameClock(): FrameClock {
  let now = 0;
  let nextHandle = 1;
  const queued = new Map<number, () => void>();
  return {
    scheduler: {
      now: () => now,
      request: (draw) => {
        const handle = nextHandle++;
        queued.set(handle, draw);
        return handle;
      },
      cancel: (handle) => {
        queued.delete(handle);
      },
    },
    tick(ms = 16) {
      now += ms;
      const due = [...queued.values()];
      queued.clear();
      for (const draw of due) draw();
    },
    idle: () => queued.size === 0,
  };
}

interface Watched {
  readonly frames: FrameClock;
  latest(): Map<SocketId, Collaborator>;
  settle(): void;
  pointerOf(person: Awareness): Collaborator['pointer'];
}

function watch(target: Awareness): Watched {
  const frames = frameClock();
  let latest = new Map<SocketId, Collaborator>();
  subscribeBoardCollaborators(
    target,
    (collaborators) => {
      latest = collaborators;
    },
    frames.scheduler,
  );
  return {
    frames,
    latest: () => latest,
    settle() {
      for (let frame = 0; frame < 20 && !frames.idle(); frame += 1) frames.tick();
    },
    pointerOf: (person) => latest.get(String(person.clientID) as SocketId)?.pointer,
  };
}

function pointAt(person: Awareness, x: number, y: number): void {
  person.setLocalStateField('board', {
    pointer: { x, y, tool: 'pointer' },
    button: 'up',
    selectedElementIds: [],
    viewport: null,
  });
}

function readerOfPage(): Awareness {
  const awareness = new Awareness(new Y.Doc());
  awareness.setLocalState(null);
  created.push(awareness);
  return awareness;
}

function boardOf(viewer: Awareness, person: Awareness): Record<string, unknown> | undefined {
  return viewer.getStates().get(person.clientID)?.board as Record<string, unknown> | undefined;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const instance of created.splice(0)) instance.destroy();
  vi.useRealTimers();
});

describe('boardCollaborators', () => {
  test('maps a peer publishing board presence to an Excalidraw collaborator', () => {
    const states = new Map<number, Record<string, unknown>>([
      [1, { user: ada, board: { pointer: null, button: 'up', selectedElementIds: [] } }],
      [
        7,
        {
          user: { ...grace, principalId: undefined },
          board: {
            pointer: { x: 12.5, y: -40, tool: 'laser' },
            button: 'down',
            selectedElementIds: ['rect-1', 'ellipse-2'],
            viewport: [0, 0, 800, 500],
          },
        },
      ],
      [9, { user: { ...ada, name: 'Lin', tabId: 'tab-lin' }, lastActiveAt: 1 }],
    ]);

    expect(boardCollaborators(states, 1)).toEqual(
      new Map([
        [
          '7',
          {
            socketId: '7',
            id: 'tab-grace',
            username: 'Grace',
            button: 'down',
            pointer: { x: 12.5, y: -40, tool: 'laser' },
            selectedElementIds: { 'rect-1': true, 'ellipse-2': true },
          },
        ],
      ]),
    );
  });

  test('keeps a peer whose presence fields are malformed, without a pointer or selection', () => {
    const states = new Map<number, Record<string, unknown>>([
      [
        3,
        {
          user: 'not a user',
          board: { pointer: { x: Number.NaN, y: 4 }, button: 'sideways', selectedElementIds: 'x' },
        },
      ],
    ]);

    expect(boardCollaborators(states, 1)).toEqual(
      new Map([
        [
          '3',
          {
            socketId: '3',
            id: undefined,
            username: undefined,
            button: 'up',
            selectedElementIds: {},
          },
        ],
      ]),
    );
  });
});

describe('board presence over awareness', () => {
  test('a peer sees the pointer, selection and departure of another person on the board', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relayBothWays(owner, member);
    const seen = watch(member);
    const ownerSocket = String(owner.clientID) as SocketId;
    const publisher = createBoardPresencePublisher(owner);
    createBoardPresencePublisher(member);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    seen.settle();
    expect(seen.latest().get(ownerSocket)).toEqual({
      socketId: ownerSocket,
      id: 'principal-ada',
      username: 'Ada',
      button: 'up',
      selectedElementIds: {},
    });

    publisher.movePointer({ x: 30, y: 60, tool: 'pointer' }, 'down');
    publisher.select(['rect-1']);
    vi.advanceTimersByTime(2 * BOARD_PRESENCE_INTERVAL_MS);
    seen.settle();
    expect(seen.latest().get(ownerSocket)).toMatchObject({
      pointer: { x: 30, y: 60, tool: 'pointer' },
      button: 'down',
      selectedElementIds: { 'rect-1': true },
    });

    publisher.leaveCanvas();
    vi.advanceTimersByTime(2 * BOARD_PRESENCE_INTERVAL_MS);
    seen.settle();
    expect(seen.latest().get(ownerSocket)).not.toHaveProperty('pointer');

    publisher.dispose();
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    seen.settle();
    expect(seen.latest().size).toBe(0);
    expect(member.getStates().get(owner.clientID)).toMatchObject({ user: ada });
  });

  test('pointer moves within one interval reach peers as the first and then the last position', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relayBothWays(owner, member);
    const publisher = createBoardPresencePublisher(owner);
    createBoardPresencePublisher(member);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);

    publisher.movePointer({ x: 1, y: 1, tool: 'pointer' }, 'up');
    publisher.movePointer({ x: 2, y: 2, tool: 'pointer' }, 'up');
    publisher.movePointer({ x: 3, y: 3, tool: 'pointer' }, 'up');
    expect(boardOf(member, owner)?.pointer).toEqual({ x: 1, y: 1, tool: 'pointer' });

    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS - 1);
    expect(boardOf(member, owner)?.pointer).toEqual({ x: 1, y: 1, tool: 'pointer' });

    vi.advanceTimersByTime(1);
    expect(boardOf(member, owner)?.pointer).toEqual({ x: 3, y: 3, tool: 'pointer' });
  });

  test('pointer and viewport changes stay local until someone else opens the board', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    const sent = relayBothWays(owner, member);
    const publisher = createBoardPresencePublisher(owner);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    const sentAlone = sent.fromA();

    publisher.movePointer({ x: 5, y: 5, tool: 'pointer' }, 'up');
    publisher.publishViewport([0, 0, 800, 500]);
    vi.advanceTimersByTime(4 * BOARD_PRESENCE_INTERVAL_MS);
    expect(sent.fromA()).toBe(sentAlone);

    createBoardPresencePublisher(member);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    expect(boardOf(member, owner)).toMatchObject({
      pointer: { x: 5, y: 5, tool: 'pointer' },
      viewport: [0, 0, 800, 500],
    });
  });

  test('pointer moves reach someone watching the board from a page, who is not shown on the board', () => {
    const owner = personOnBoard(ada);
    const reader = readerOfPage();
    relayBothWays(owner, reader);
    const publisher = createBoardPresencePublisher(owner);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    publisher.movePointer({ x: 5, y: 5, tool: 'pointer' }, 'up');
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    expect(boardOf(reader, owner)?.pointer).toBeNull();

    watchBoard(reader);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    expect(boardOf(reader, owner)?.pointer).toEqual({ x: 5, y: 5, tool: 'pointer' });
    expect(boardCollaborators(owner.getStates(), owner.clientID).size).toBe(0);

    publisher.movePointer({ x: 7, y: 7, tool: 'pointer' }, 'up');
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    expect(boardOf(reader, owner)?.pointer).toEqual({ x: 7, y: 7, tool: 'pointer' });

    publisher.leaveCanvas();
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    expect(boardOf(reader, owner)?.pointer).toBeNull();
  });

  test('a page watches the board until the last of its embeds of that board closes', () => {
    const reader = readerOfPage();
    const stopInline = watchBoard(reader);
    const stopFullScreen = watchBoard(reader);

    stopFullScreen();
    expect(reader.getLocalState()).toEqual({ watching: true });

    stopInline();
    expect(reader.getLocalState()).toBeNull();
  });

  test('re-reporting an unchanged selection publishes nothing', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    const sent = relayBothWays(owner, member);
    const publisher = createBoardPresencePublisher(owner);
    createBoardPresencePublisher(member);
    publisher.select(['rect-1']);
    vi.advanceTimersByTime(2 * BOARD_PRESENCE_INTERVAL_MS);
    const sentAfterSelecting = sent.fromA();

    publisher.select(['rect-1']);
    publisher.select(['rect-1']);
    vi.advanceTimersByTime(2 * BOARD_PRESENCE_INTERVAL_MS);

    expect(sent.fromA()).toBe(sentAfterSelecting);
  });

  test('board updates do not bring back presence the session cleared', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relayBothWays(owner, member);
    const publisher = createBoardPresencePublisher(owner);
    createBoardPresencePublisher(member);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);

    owner.setLocalState(null);
    publisher.select(['rect-1']);
    publisher.movePointer({ x: 9, y: 9, tool: 'pointer' }, 'up');
    vi.advanceTimersByTime(2 * BOARD_PRESENCE_INTERVAL_MS);

    expect(owner.getLocalState()).toBeNull();
    expect(member.getStates().has(owner.clientID)).toBe(false);
  });
});

describe("drawing other people's pointers", () => {
  test('a change from another person is drawn on the next animation frame', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);

    pointAt(owner, 10, 20);
    expect(seen.pointerOf(owner)).toBeUndefined();

    seen.frames.tick();
    expect(seen.pointerOf(owner)).toEqual({ x: 10, y: 20, tool: 'pointer' });
    expect(seen.frames.idle()).toBe(true);
  });

  test('a pointer glides to each new position over the gap between updates', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);
    pointAt(owner, 0, 0);
    seen.frames.tick(16);
    seen.frames.tick(32);

    pointAt(owner, 100, 0);
    seen.frames.tick(16);
    expect(seen.pointerOf(owner)?.x).toBe(0);
    seen.frames.tick(24);
    expect(seen.pointerOf(owner)?.x).toBe(50);
    seen.frames.tick(24);
    expect(seen.pointerOf(owner)?.x).toBe(100);
    expect(seen.frames.idle()).toBe(true);
  });

  test('a position that arrives mid-glide continues from where the pointer is drawn', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);
    pointAt(owner, 0, 0);
    seen.frames.tick(16);
    seen.frames.tick(32);
    pointAt(owner, 100, 0);
    seen.frames.tick(16);
    seen.frames.tick(24);

    pointAt(owner, 200, 0);
    seen.frames.tick(12);
    expect(seen.pointerOf(owner)?.x).toBe(75);
    seen.frames.tick(18);
    expect(seen.pointerOf(owner)?.x).toBe(137.5);
    seen.frames.tick(18);
    expect(seen.pointerOf(owner)?.x).toBe(200);
    expect(seen.frames.idle()).toBe(true);
  });

  test('after a pause, a pointer glides to its next position within the glide cap', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);
    pointAt(owner, 0, 0);
    seen.frames.tick(16);
    seen.frames.tick(1_000);

    pointAt(owner, 100, 0);
    seen.frames.tick(16);
    seen.frames.tick(MAX_POINTER_GLIDE_MS / 2);
    expect(seen.pointerOf(owner)?.x).toBe(50);
    seen.frames.tick(MAX_POINTER_GLIDE_MS / 2);
    expect(seen.pointerOf(owner)?.x).toBe(100);
  });

  test('a change that leaves the pointer where it is does not restart its glide', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);
    pointAt(owner, 0, 0);
    seen.frames.tick(16);
    seen.frames.tick(32);
    pointAt(owner, 100, 0);
    seen.frames.tick(16);
    seen.frames.tick(12);
    expect(seen.pointerOf(owner)?.x).toBe(25);

    owner.setLocalStateField('board', {
      pointer: { x: 100, y: 0, tool: 'pointer' },
      button: 'up',
      selectedElementIds: ['rect-1'],
      viewport: null,
    });
    seen.frames.tick(4);

    expect(seen.pointerOf(owner)?.x).toBeCloseTo(100 / 3);
    expect(seen.latest().get(String(owner.clientID) as SocketId)?.selectedElementIds).toEqual({
      'rect-1': true,
    });
    seen.frames.tick(8);
    expect(seen.pointerOf(owner)?.x).toBe(50);
    seen.frames.tick(24);
    expect(seen.pointerOf(owner)?.x).toBe(100);
  });

  test('a press, release or tool switch is drawn exactly where it was published', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);
    const laserAt = (x: number, button: 'up' | 'down') =>
      owner.setLocalStateField('board', {
        pointer: { x, y: 0, tool: 'laser' },
        button,
        selectedElementIds: [],
        viewport: null,
      });
    pointAt(owner, 0, 0);
    seen.frames.tick(16);
    seen.frames.tick(32);
    pointAt(owner, 100, 0);
    seen.frames.tick(16);

    laserAt(140, 'up');
    seen.frames.tick(16);
    expect(seen.pointerOf(owner)).toEqual({ x: 140, y: 0, tool: 'laser' });

    laserAt(180, 'down');
    seen.frames.tick(16);
    expect(seen.pointerOf(owner)?.x).toBe(180);
    expect(seen.latest().get(String(owner.clientID) as SocketId)?.button).toBe('down');

    laserAt(260, 'down');
    seen.frames.tick(16);
    laserAt(300, 'up');
    seen.frames.tick(16);
    expect(seen.pointerOf(owner)?.x).toBe(300);
    expect(seen.latest().get(String(owner.clientID) as SocketId)?.button).toBe('up');
  });

  test('a pointer that leaves the canvas stops being drawn on the next frame', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relay(owner, member);
    const seen = watch(member);
    pointAt(owner, 0, 0);
    seen.frames.tick(16);
    seen.frames.tick(32);
    pointAt(owner, 100, 0);
    seen.frames.tick(16);
    expect(seen.pointerOf(owner)).toEqual({ x: 0, y: 0, tool: 'pointer' });

    owner.setLocalStateField('board', {
      pointer: null,
      button: 'up',
      selectedElementIds: [],
      viewport: null,
    });
    seen.frames.tick(16);

    expect(seen.pointerOf(owner)).toBeUndefined();
    expect(seen.frames.idle()).toBe(true);
  });
});

describe('followBoardViewport', () => {
  test('shows each new viewport the followed tab publishes, once', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relayBothWays(owner, member);
    const publisher = createBoardPresencePublisher(owner);
    createBoardPresencePublisher(member);
    const applied: SceneBounds[] = [];
    followBoardViewport(member, 'tab-ada', (bounds) => applied.push(bounds));

    publisher.publishViewport([0, 0, 800, 500]);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    publisher.select(['rect-1']);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);
    publisher.publishViewport([100, 40, 900, 540]);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);

    expect(applied).toEqual([
      [0, 0, 800, 500],
      [100, 40, 900, 540],
    ]);
  });

  test('a board that withdraws its viewport leaves its followers where they are', () => {
    const owner = personOnBoard(ada);
    const member = personOnBoard(grace);
    relayBothWays(owner, member);
    const publisher = createBoardPresencePublisher(owner);
    createBoardPresencePublisher(member);
    const applied: SceneBounds[] = [];
    followBoardViewport(member, 'tab-ada', (bounds) => applied.push(bounds));
    publisher.publishViewport([0, 0, 800, 500]);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);

    publisher.publishViewport(null);
    vi.advanceTimersByTime(BOARD_PRESENCE_INTERVAL_MS);

    expect(boardOf(member, owner)?.viewport).toBeNull();
    expect(applied).toEqual([[0, 0, 800, 500]]);
  });
});
