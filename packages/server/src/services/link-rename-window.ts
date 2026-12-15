import { getLogger } from '../runtime-logger.ts';
import type {
  CommittedPageRewrite,
  LinkRenameSettlement,
  LinkRenameWindows,
} from '../storage/providers.ts';

const log = getLogger('services:link-rename-window');

const REPORTED_REFERRERS = 5;

type ClosePhase = LinkRenameSettlement['phase'] | 'close';

const FAILED_CLOSE_LEAVES_HOLD_OPEN = {
  settle: false,
  requeue: false,
  'wait-only': true,
  close: true,
} as const satisfies Record<ClosePhase, boolean>;

export interface OpenLinkRenameWindow {
  readonly id: string;
  settle(referrers: readonly CommittedPageRewrite[]): Promise<void>;
}

export async function withLinkRenameWindow<T>(
  windows: LinkRenameWindows | undefined,
  run: (window: OpenLinkRenameWindow | undefined) => Promise<T>,
): Promise<T> {
  if (windows === undefined) return run(undefined);
  const id = await windows.open();
  const close = (settlement?: LinkRenameSettlement) =>
    windows.close(id, settlement).then(
      () => true,
      (error: unknown) => {
        const phase: ClosePhase = settlement?.phase ?? 'close';
        log.warn(
          {
            err: error,
            renameWindow: id,
            phase,
            rewrittenPages: settlement?.referrers.length ?? 0,
          },
          FAILED_CLOSE_LEAVES_HOLD_OPEN[phase]
            ? 'closing a link rename window failed; reads refuse until it expires or storage reopens'
            : 'closing a link rename window failed',
        );
        return false;
      },
    );
  let settled = false;
  const settle = async (referrers: readonly CommittedPageRewrite[]) => {
    settled = true;
    if (await close({ phase: 'settle', referrers })) return;
    if (await close({ phase: 'requeue', referrers })) return;
    if (await close({ phase: 'wait-only', referrers })) return;
    if (referrers.length === 0) return;
    log.error(
      {
        renameWindow: id,
        rewrittenPages: referrers.length,
        referrers: referrers.slice(0, REPORTED_REFERRERS).map((referrer) => referrer.id),
      },
      'a file move registered no link waits because every close failed; link reads can return older links once its rename window ends',
    );
  };
  try {
    return await run({ id, settle });
  } finally {
    if (!settled) await close();
  }
}
