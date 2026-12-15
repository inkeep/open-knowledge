import { type DocNoticeWire, docNoticePath } from '@inkeep/openknowledge-core';
import {
  encodeLocalListCursor,
  localApiContract,
  readLocalListCursor,
} from '@inkeep/openknowledge-core/local-api';
import { LATEST_INPUT_TIME } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { z } from 'zod';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

type DocumentRefreshTrigger = 'focus' | 'reconnect';

interface DocumentRefreshResult {
  checked: number;
  found: number;
}

export type RefreshDocumentsFromDisk = (
  paths: readonly string[],
  trigger: DocumentRefreshTrigger,
) => Promise<DocumentRefreshResult>;

export interface DocNoticePosition {
  readonly at: number;
  readonly id: number;
}

export interface ListedDocNotice {
  readonly position: DocNoticePosition;
  readonly notice: DocNoticeWire;
}

export interface DocNoticePageRequest {
  readonly after: DocNoticePosition | undefined;
  readonly limit: number;
  readonly includeTotalCount: boolean;
}

export interface DocNoticePage {
  readonly notices: readonly ListedDocNotice[];
  readonly totalCount: number | undefined;
}

export interface LocalDocumentsApiDeps {
  readonly docNotices: {
    list(page: DocNoticePageRequest): Promise<DocNoticePage>;
    dismiss(path: string, id: string): boolean | Promise<boolean>;
  } | null;
  readonly refreshDocumentsFromDisk: RefreshDocumentsFromDisk;
}

function publishedNotice({ docName, ...notice }: DocNoticeWire) {
  return { ...notice, path: docNoticePath({ docName, file: notice.file }) };
}

const NoticePositionSchema = z.tuple([
  z.number().int().nonnegative().max(LATEST_INPUT_TIME),
  z.number().int().positive(),
]);

export function createLocalDocumentsApi(
  deps: LocalDocumentsApiDeps,
  semantics: LocalCallSemantics,
) {
  const { docNotices, refreshDocumentsFromDisk } = deps;
  const api = implement({
    docNotices: localApiContract.docNotices,
    documents: localApiContract.documents,
  })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);

  return {
    docNotices: {
      list: api.docNotices.list.handler(async ({ input, errors }) => {
        const read = readLocalListCursor(input.cursor, NoticePositionSchema);
        if (read.kind === 'malformed')
          throw errors.BAD_REQUEST({
            message: 'This cursor is not a nextCursor of a document notice list.',
          });
        if (docNotices === null)
          return {
            items: [],
            nextCursor: null,
            ...(input.includeTotalCount ? { totalCount: 0 } : {}),
          };
        const { notices: listed, totalCount } = await docNotices.list({
          after: read.after === undefined ? undefined : { at: read.after[0], id: read.after[1] },
          limit: input.limit + 1,
          includeTotalCount: input.includeTotalCount,
        });
        const page = listed.slice(0, input.limit);
        const last = page.at(-1);
        return {
          items: page.map(({ notice }) => publishedNotice(notice)),
          nextCursor:
            listed.length > page.length && last !== undefined
              ? encodeLocalListCursor([last.position.at, last.position.id])
              : null,
          ...(input.includeTotalCount && totalCount !== undefined ? { totalCount } : {}),
        };
      }),
      dismiss: api.docNotices.dismiss.handler(async ({ input }) => ({
        dismissed: (await docNotices?.dismiss(input.path, input.id)) ?? false,
      })),
    },
    documents: {
      refresh: api.documents.refresh.handler(async ({ input }) => ({
        found: (await refreshDocumentsFromDisk(input.paths, 'focus')).found,
      })),
    },
  };
}
