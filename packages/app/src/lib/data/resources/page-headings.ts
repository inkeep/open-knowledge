import { documentPathOf } from '@/lib/document-paths';
import { rereadingWhenListChanged } from '../reread-changed-list';
import { defineResource } from '../resource';
import { v1, v1EveryPage, v1LoadFailure } from '../sources';

const lookupDocument = v1(
  (api) => api.brains.documents.lookup,
  ({ brainId }, path: string) => ({ brainId, path }),
);

const documentHeadings = rereadingWhenListChanged(
  v1EveryPage(
    (api) => api.brains.documents.headings.list,
    ({ brainId }, documentId: string) => ({ brainId, documentId }),
    { validation: 'full' },
  ),
);

export const pageHeadings = defineResource({
  name: 'page-headings',
  version: 1,
  scope: 'project',
  fresh: Number.POSITIVE_INFINITY,
  source: {
    ...documentHeadings,
    load: async (context, docName: string) => {
      const path = await documentPathOf(docName, { signal: context.signal }).catch(
        (error: unknown) => {
          throw v1LoadFailure(context, lookupDocument.procedure, error);
        },
      );
      const { id } = await lookupDocument.load(context, path);
      return documentHeadings.load(context, id);
    },
  },
});
