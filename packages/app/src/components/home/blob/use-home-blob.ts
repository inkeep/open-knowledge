import { type RefObject, useEffect, useRef, useState } from 'react';

const IDLE_HIDE_MS = 20_000;
const HOLD_STILL_MS = 1_500;

export type HomeBlobMode = 'hidden' | 'out' | 'running';

export interface PendingGrab {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly t: number;
}

export interface HomeBlob {
  readonly mode: HomeBlobMode;
  readonly watching: boolean;
  readonly held: boolean;
  readonly releasedFrom: DOMRect | null;
  readonly homing: boolean;
  readonly spot: RefObject<HTMLDivElement | null>;
  readonly takeGrab: () => PendingGrab | null;
  readonly release: (from?: DOMRect, grab?: PendingGrab) => void;
  readonly poke: () => void;
  readonly stayOut: () => void;
  readonly goHome: () => void;
  readonly arrivedHome: () => void;
  readonly run: () => void;
  readonly stopRunning: () => void;
  readonly reset: () => void;
  readonly composerFocused: (focused: boolean) => void;
}

export function useHomeBlob(idleBehavior: 'return' | 'stay-out' = 'return'): HomeBlob {
  const [mode, setMode] = useState<HomeBlobMode>('hidden');
  const [watching, setWatching] = useState(false);
  const [held, setHeld] = useState(false);
  const [releasedFrom, setReleasedFrom] = useState<DOMRect | null>(null);
  const [homing, setHoming] = useState(false);
  const spot = useRef<HTMLDivElement>(null);
  const pendingGrab = useRef<PendingGrab | null>(null);
  const forgetGrab = useRef<(() => void) | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopIdle = () => {
    if (idleTimer.current !== null) clearTimeout(idleTimer.current);
    idleTimer.current = null;
  };
  const armIdle = () => {
    stopIdle();
    if (idleBehavior === 'stay-out') return;
    idleTimer.current = setTimeout(() => setHoming(true), IDLE_HIDE_MS);
  };

  const dropGrab = () => {
    forgetGrab.current?.();
    forgetGrab.current = null;
    pendingGrab.current = null;
  };
  const keepGrab = (grab: PendingGrab) => {
    const ended = (event: PointerEvent) => {
      if (event.pointerId === grab.pointerId) dropGrab();
    };
    window.addEventListener('pointerup', ended, true);
    window.addEventListener('pointercancel', ended, true);
    forgetGrab.current = () => {
      window.removeEventListener('pointerup', ended, true);
      window.removeEventListener('pointercancel', ended, true);
    };
    pendingGrab.current = grab;
  };

  const holdStill = () => {
    if (holdTimer.current !== null) clearTimeout(holdTimer.current);
    setHeld(true);
    holdTimer.current = setTimeout(() => setHeld(false), HOLD_STILL_MS);
  };

  useEffect(
    () => () => {
      if (idleTimer.current !== null) clearTimeout(idleTimer.current);
      if (holdTimer.current !== null) clearTimeout(holdTimer.current);
      forgetGrab.current?.();
    },
    [],
  );

  return {
    mode,
    watching,
    held,
    releasedFrom,
    homing,
    spot,
    takeGrab: () => {
      const grab = pendingGrab.current;
      dropGrab();
      return grab;
    },
    release: (from, grab) => {
      dropGrab();
      if (grab !== undefined) keepGrab(grab);
      setHoming(false);
      setReleasedFrom(from ?? null);
      setMode('out');
      armIdle();
    },
    poke: () => {
      holdStill();
      armIdle();
    },
    stayOut: armIdle,
    goHome: () => {
      stopIdle();
      setHoming(true);
    },
    arrivedHome: () => {
      setHoming(false);
      setMode('hidden');
    },
    run: () => {
      stopIdle();
      setHoming(false);
      setMode('running');
    },
    stopRunning: () => {
      setHoming(false);
      setReleasedFrom(null);
      setMode('out');
      armIdle();
    },
    reset: () => {
      stopIdle();
      dropGrab();
      if (holdTimer.current !== null) clearTimeout(holdTimer.current);
      holdTimer.current = null;
      setHeld(false);
      setWatching(false);
      setReleasedFrom(null);
      setHoming(false);
      setMode('hidden');
    },
    composerFocused: (focused) => {
      setWatching(focused);
      if (!focused) return;
      stopIdle();
      setHoming(false);
      setMode('hidden');
    },
  };
}
