import type { CloudFolderNoticeReason } from '@inkeep/openknowledge-core/desktop-bridge';
import type { CustodyStore, NoticeInput } from './custody-store.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import { countNotice } from './telemetry.ts';

const NOTICE_LOG_MESSAGE = 'notice';

export interface NoticeEvent {
  readonly workspaceId: string;
  readonly actor: string;
  readonly reason: CloudFolderNoticeReason;
  readonly doc?: string | null;
  readonly detail?: string | null;
  readonly createdSeq?: number | null;
}

export type NoticeListener = (event: NoticeEvent) => void;

export class NoticeRecorder {
  readonly #custody: CustodyStore;
  readonly #logger: DaemonLogger;
  readonly #onNotice: NoticeListener | null;

  constructor(
    custody: CustodyStore,
    logger: DaemonLogger = getDaemonLogger('ok-daemon-notices'),
    onNotice?: NoticeListener,
  ) {
    this.#custody = custody;
    this.#logger = logger;
    this.#onNotice = onNotice ?? null;
  }

  record(event: NoticeEvent): void {
    const notice: NoticeInput = {
      actor: event.actor,
      reason: event.reason,
      doc: event.doc ?? null,
      detail: event.detail ?? null,
      createdSeq: event.createdSeq ?? null,
    };
    this.#custody.recordNotice(event.workspaceId, notice);
    countNotice(event.reason);
    this.#logger.info(
      { actor: event.actor, doc: event.doc ?? null, reason: event.reason, detail: notice.detail },
      NOTICE_LOG_MESSAGE,
    );
    this.#onNotice?.(event);
  }
}
