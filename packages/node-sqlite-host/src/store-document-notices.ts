import {
  type DocNoticeWire,
  docNoticeFromRecord,
  storedDocNoticeHoldCause,
  storedDocNoticeKind,
} from '@inkeep/openknowledge-core';
import { localServerContract } from '@inkeep/openknowledge-core/local-api';
import { getPublicApiMeta, timeIdOrder } from '@inkeep/openknowledge-core/public-api';
import {
  DOCUMENT_NOTICE_ACTOR as ACTOR,
  documentNoticeWorkspace,
  HOST_DOCUMENT_NOTICE_REASON,
  KEPT_VERSION_NOTICE_REASON,
  type KeptVersionNoticeState,
  resolveHostDocumentNotice,
  resolveKeptVersionNotice,
  settleKeptVersionNotice,
} from '@inkeep/openknowledge-local-brain';
import { getLogger } from '@inkeep/openknowledge-server';
import type { BrainDb, BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';

const REASON = 'document-not-utf8';
const log = getLogger('store-document-notices');

interface NoticeRow {
  readonly id: number;
  readonly detail: string | null;
}

interface ListedNoticeRow extends NoticeRow {
  readonly doc_id: string | null;
  readonly reason: string;
}

interface OrderedNoticeRow extends ListedNoticeRow {
  readonly first_at: string;
}

interface NoticePosition {
  readonly at: number;
  readonly id: number;
}

interface ListedNotice {
  readonly position: NoticePosition;
  readonly notice: DocNoticeWire;
}

const NOTICE_ORDER = timeIdOrder(
  getPublicApiMeta(localServerContract.docNotices.list)?.defaultOrder,
);
const SQL_DIRECTION = { asc: 'ASC', desc: 'DESC' } as const;
const SEEK_OPERATOR = { asc: '>', desc: '<' } as const;
const FIRST_AT_SQL = "(detail ->> 'firstAt')";
const LISTED_NOTICE_SQL = `SELECT id, doc_id, reason, detail, ${FIRST_AT_SQL} AS first_at FROM notice
  WHERE workspace_id = ? AND actor = ? AND reason IN (?, ?, ?)`;
const NOTICE_SEEK_SQL = `(${FIRST_AT_SQL} ${SEEK_OPERATOR[NOTICE_ORDER.time.direction]} ? OR (${FIRST_AT_SQL} = ? AND id ${SEEK_OPERATOR[NOTICE_ORDER.id.direction]} ?))`;
const NOTICE_ORDER_SQL = `ORDER BY ${FIRST_AT_SQL} ${SQL_DIRECTION[NOTICE_ORDER.time.direction]}, id ${SQL_DIRECTION[NOTICE_ORDER.id.direction]}`;

interface NoticePageRequest {
  readonly after: NoticePosition | undefined;
  readonly limit: number;
  readonly includeTotalCount: boolean;
}

interface NoticePage {
  readonly notices: ListedNotice[];
  readonly totalCount: number | undefined;
}

interface ListedNotices extends NoticePage {
  readonly withdrawn: number;
  readonly updated: number;
}

interface RowNotice {
  readonly resolved: KeptVersionNoticeState | undefined;
  readonly notice: DocNoticeWire | undefined;
}

const LISTED_REASONS = [REASON, KEPT_VERSION_NOTICE_REASON, HOST_DOCUMENT_NOTICE_REASON] as const;

const STORED_PATH = 'docName';

interface NoticeDetail {
  readonly [STORED_PATH]: string;
  readonly file: string;
  readonly firstAt: string;
  readonly dismissed: boolean;
}

function detailOf(row: NoticeRow): NoticeDetail {
  const value: unknown = JSON.parse(row.detail ?? '');
  if (
    typeof value !== 'object' ||
    value === null ||
    !(STORED_PATH in value) ||
    typeof value[STORED_PATH] !== 'string' ||
    !('file' in value) ||
    typeof value.file !== 'string' ||
    !('firstAt' in value) ||
    typeof value.firstAt !== 'string' ||
    !('dismissed' in value) ||
    typeof value.dismissed !== 'boolean'
  )
    throw new Error('Store document notice has invalid state');
  return value as NoticeDetail;
}

export class StoreDocumentNotices {
  readonly #db: BrainDb;
  readonly #brainId: string;
  readonly #workspaceId: string;
  readonly #signal: () => void;

  constructor(db: BrainDb, brainId: string, signal: () => void) {
    this.#db = db;
    this.#brainId = brainId;
    this.#workspaceId = documentNoticeWorkspace(brainId);
    this.#signal = signal;
  }

  async observe(unreadable: readonly string[]): Promise<void> {
    const current = new Map(unreadable.map((file) => [file, file]));
    const changes = await this.#db.transaction((tx) => {
      const rows = tx.query<NoticeRow>(
        'SELECT id, detail FROM notice WHERE workspace_id = ? AND actor = ? AND reason = ? ORDER BY id',
        [this.#workspaceId, ACTOR, REASON],
      ).rows;
      let raised = 0;
      let withdrawn = 0;
      let retargeted = 0;
      for (const row of rows) {
        const detail = detailOf(row);
        const file = current.get(detail[STORED_PATH]);
        if (file === undefined) {
          tx.query('DELETE FROM notice WHERE id = ? AND workspace_id = ?', [
            row.id,
            this.#workspaceId,
          ]);
          withdrawn++;
          continue;
        }
        current.delete(detail[STORED_PATH]);
        if (file !== detail.file) {
          tx.query('UPDATE notice SET detail = ? WHERE id = ? AND workspace_id = ?', [
            JSON.stringify({ ...detail, file }),
            row.id,
            this.#workspaceId,
          ]);
          retargeted++;
        }
      }
      for (const [documentPath, file] of current) {
        tx.query(
          'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, NULL, ?, ?, ?, NULL)',
          [
            this.#workspaceId,
            ACTOR,
            REASON,
            JSON.stringify({
              [STORED_PATH]: documentPath,
              file,
              firstAt: new Date().toISOString(),
              dismissed: false,
            } satisfies NoticeDetail),
          ],
        );
        raised++;
      }
      return { raised, withdrawn, retargeted };
    });
    if (changes.raised + changes.withdrawn + changes.retargeted > 0) {
      log.info(
        { ...changes, cause: storedDocNoticeHoldCause('not_utf8') },
        'Store document notices changed',
      );
      this.#signal();
    }
  }

  async list(page: NoticePageRequest): Promise<NoticePage> {
    const read = await this.#db.transaction((tx) => this.#listed(tx, page, false), {
      mode: 'deferred',
    });
    const listed =
      read.withdrawn + read.updated === 0
        ? read
        : await this.#db.transaction((tx) => this.#listed(tx, page, true));
    if (listed.withdrawn + listed.updated > 0)
      log.info(
        { withdrawn: listed.withdrawn, updated: listed.updated, cause: 'kept-version' },
        'Store document notices changed',
      );
    return { notices: listed.notices, totalCount: listed.totalCount };
  }

  #listed(tx: BrainTransaction, page: NoticePageRequest, settle: boolean): ListedNotices {
    const notices: ListedNotice[] = [];
    let withdrawn = 0;
    let updated = 0;
    let after = page.after;
    while (notices.length < page.limit) {
      const seekAt = after === undefined ? undefined : new Date(after.at).toISOString();
      const rows = tx.query<OrderedNoticeRow>(
        `${LISTED_NOTICE_SQL}${after === undefined ? '' : ` AND ${NOTICE_SEEK_SQL}`} ${NOTICE_ORDER_SQL} LIMIT ?`,
        [
          this.#workspaceId,
          ACTOR,
          ...LISTED_REASONS,
          ...(after === undefined ? [] : [seekAt, seekAt, after.id]),
          page.limit,
        ],
      ).rows;
      for (const row of rows) {
        if (notices.length === page.limit) break;
        after = { at: Date.parse(row.first_at), id: row.id };
        const { resolved, notice } = this.#rowNotice(tx, row);
        if (resolved?.state === 'withdrawn') withdrawn++;
        if (resolved?.state === 'updated') updated++;
        if (settle && resolved !== undefined)
          settleKeptVersionNotice(tx, this.#brainId, row, resolved);
        if (notice !== undefined)
          notices.push({ position: { at: Date.parse(row.first_at), id: row.id }, notice });
      }
      if (rows.length < page.limit) break;
    }
    return {
      notices,
      totalCount: page.includeTotalCount ? this.#counted(tx) : undefined,
      withdrawn,
      updated,
    };
  }

  #counted(tx: BrainTransaction): number {
    const rows = tx.query<ListedNoticeRow>(LISTED_NOTICE_SQL, [
      this.#workspaceId,
      ACTOR,
      ...LISTED_REASONS,
    ]).rows;
    return rows.filter((row) => this.#rowNotice(tx, row).notice !== undefined).length;
  }

  #rowNotice(tx: BrainTransaction, row: ListedNoticeRow): RowNotice {
    const resolved = this.#resolved(tx, row);
    if (resolved !== undefined)
      return {
        resolved,
        notice: 'notice' in resolved ? docNoticeFromRecord(resolved.notice) : undefined,
      };
    const detail = detailOf(row);
    return {
      resolved,
      notice: detail.dismissed
        ? undefined
        : {
            id: String(row.id),
            path: detail[STORED_PATH],
            file: detail.file,
            kind: 'save_held',
            cause: 'not_utf8',
            createdAt: detail.firstAt,
            lastAt: detail.firstAt,
            events: 1,
          },
    };
  }

  #resolved(tx: BrainTransaction, row: ListedNoticeRow): KeptVersionNoticeState | undefined {
    if (row.reason === KEPT_VERSION_NOTICE_REASON)
      return resolveKeptVersionNotice(tx, this.#brainId, row);
    if (row.reason === HOST_DOCUMENT_NOTICE_REASON) return resolveHostDocumentNotice(row);
    return undefined;
  }

  async dismiss(documentPath: string, id: string): Promise<boolean> {
    const numericId = Number(id);
    if (!Number.isSafeInteger(numericId) || numericId <= 0 || String(numericId) !== id)
      return false;
    const cause = await this.#db.transaction((tx): string | undefined => {
      const row = tx.query<ListedNoticeRow>(
        'SELECT id, doc_id, reason, detail FROM notice WHERE id = ? AND workspace_id = ? AND actor = ? AND reason IN (?, ?, ?)',
        [
          numericId,
          this.#workspaceId,
          ACTOR,
          REASON,
          KEPT_VERSION_NOTICE_REASON,
          HOST_DOCUMENT_NOTICE_REASON,
        ],
      ).rows[0];
      if (row === undefined) return undefined;
      const resolved = this.#resolved(tx, row);
      if (resolved !== undefined) {
        const notice =
          'notice' in resolved && resolved.notice.documentPath === documentPath
            ? resolved.notice
            : undefined;
        if (notice !== undefined || resolved.state === 'withdrawn')
          tx.query('DELETE FROM notice WHERE id = ? AND workspace_id = ?', [
            numericId,
            this.#workspaceId,
          ]);
        return notice === undefined ? undefined : storedDocNoticeKind(notice.kind);
      }
      const detail = detailOf(row);
      if (detail[STORED_PATH] !== documentPath || detail.dismissed) return undefined;
      tx.query('UPDATE notice SET detail = ? WHERE id = ? AND workspace_id = ?', [
        JSON.stringify({ ...detail, dismissed: true }),
        numericId,
        this.#workspaceId,
      ]);
      return storedDocNoticeHoldCause('not_utf8');
    });
    if (cause === undefined) return false;
    log.info({ cause }, 'Store document notice dismissed');
    this.#signal();
    return true;
  }
}
