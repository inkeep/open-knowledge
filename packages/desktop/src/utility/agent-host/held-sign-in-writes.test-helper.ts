import { basename, dirname } from 'node:path';
import { onTestFinished } from 'vitest';

type FsPromises = typeof import('node:fs/promises');

type GateOutcome = 'release' | 'abandon';

interface HeldWrite {
  readonly root: string;
  readonly arrive: (path: string) => void;
  readonly gate: Promise<GateOutcome>;
  readonly finished: () => void;
}

interface HeldRemoval {
  readonly path: string;
  readonly arrive: () => void;
  readonly gate: Promise<void>;
  readonly finished: () => void;
}

const state: {
  held: HeldWrite | undefined;
  heldRemoval: HeldRemoval | undefined;
  readonly removed: string[];
} = {
  held: undefined,
  heldRemoval: undefined,
  removed: [],
};

const isSignInWriteUnder = (root: string, path: string): boolean =>
  dirname(dirname(path)) === root && basename(path).startsWith('sign-in.json');

export function withHeldSignInWrites(actual: FsPromises): FsPromises {
  return {
    ...actual,
    rename: (async (...args: Parameters<FsPromises['rename']>) => {
      const held = state.held;
      const path = String(args[1]);
      if (held === undefined || !isSignInWriteUnder(held.root, path)) {
        return actual.rename(...args);
      }
      state.held = undefined;
      held.arrive(path);
      try {
        if ((await held.gate) === 'abandon') {
          throw new Error(`held sign-in write abandoned at test end: ${path}`);
        }
        return await actual.rename(...args);
      } finally {
        held.finished();
      }
    }) as FsPromises['rename'],
    rm: (async (...args: Parameters<FsPromises['rm']>) => {
      const path = String(args[0]);
      state.removed.push(path);
      const held = state.heldRemoval;
      if (held === undefined || held.path !== path) return actual.rm(...args);
      state.heldRemoval = undefined;
      held.arrive();
      try {
        await held.gate;
        return await actual.rm(...args);
      } finally {
        held.finished();
      }
    }) as FsPromises['rm'],
  };
}

export function holdNextSignInWrite(root: string): {
  readonly arrived: Promise<string>;
  readonly release: () => void;
} {
  const arrived = Promise.withResolvers<string>();
  const gate = Promise.withResolvers<GateOutcome>();
  const finished = Promise.withResolvers<void>();
  let engaged = false;
  state.held = {
    root,
    arrive: (path) => {
      engaged = true;
      arrived.resolve(path);
    },
    gate: gate.promise,
    finished: finished.resolve,
  };
  onTestFinished(async () => {
    if (state.held?.root === root) state.held = undefined;
    gate.resolve('abandon');
    if (engaged) await finished.promise;
  });
  return { arrived: arrived.promise, release: () => gate.resolve('release') };
}

export function holdNextRemoval(path: string): {
  readonly arrived: Promise<void>;
  readonly release: () => void;
} {
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let engaged = false;
  state.heldRemoval = {
    path,
    arrive: () => {
      engaged = true;
      arrived.resolve();
    },
    gate: gate.promise,
    finished: finished.resolve,
  };
  onTestFinished(async () => {
    if (state.heldRemoval?.path === path) state.heldRemoval = undefined;
    gate.resolve();
    if (engaged) await finished.promise;
  });
  return { arrived: arrived.promise, release: () => gate.resolve() };
}

export function removalsOf(path: string): number {
  return state.removed.filter((removed) => removed === path).length;
}
