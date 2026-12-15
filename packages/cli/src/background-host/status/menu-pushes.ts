import type { MenuModel } from '@inkeep/openknowledge-core/server';

export const MENU_PUSH_COALESCE_MS = 1_000;
export const MENU_DISCOVERY_REUSE_MS = 30_000;
export const MENU_PUSH_RETRY_MS = 5_000;
const RECENCY_BUCKET_MS = 60_000;

export interface MenuPushesOptions {
  readonly model: () => MenuModel;
  readonly publish: () => void;
  readonly nextCheck: () => number | null;
  readonly log: (message: string) => void;
}

export interface MenuPushes {
  changed(): void;
  close(): void;
}

function menuDigest(model: MenuModel): string {
  return JSON.stringify(model, (key, value: unknown) => {
    if (key === 'lastTouched') return undefined;
    if (key === 'lastSeen' && typeof value === 'number')
      return Math.floor(value / RECENCY_BUCKET_MS);
    return value;
  });
}

export function createMenuPushes(options: MenuPushesOptions): MenuPushes {
  let failure: string | undefined;
  const build = (): string | null => {
    try {
      const digest = menuDigest(options.model());
      if (failure !== undefined) options.log('menu view builds again');
      failure = undefined;
      return digest;
    } catch (error) {
      const cause = `menu view could not be built for a push: ${error instanceof Error ? error.message : String(error)}`;
      if (cause !== failure) options.log(cause);
      failure = cause;
      return null;
    }
  };
  let shown = build();
  let coalescing: ReturnType<typeof setTimeout> | undefined;
  let due: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const arm = (failed: boolean) => {
    clearTimeout(due);
    due = undefined;
    const next = options.nextCheck();
    if (next === null) return;
    due = setTimeout(
      () => {
        due = undefined;
        check();
      },
      Math.max(failed ? MENU_PUSH_RETRY_MS : 0, next - Date.now()),
    );
    due.unref();
  };

  const check = () => {
    if (closed) return;
    const digest = build();
    if (digest !== null && digest !== shown) {
      shown = digest;
      options.publish();
    }
    arm(digest === null);
  };

  arm(shown === null);
  return {
    changed() {
      if (closed || coalescing !== undefined) return;
      coalescing = setTimeout(() => {
        coalescing = undefined;
        check();
      }, MENU_PUSH_COALESCE_MS);
      coalescing.unref();
    },
    close() {
      closed = true;
      clearTimeout(coalescing);
      clearTimeout(due);
      coalescing = undefined;
      due = undefined;
    },
  };
}
