import type { onLoadDocumentPayload } from '@hocuspocus/server';
import { linkedPath } from './brain-document-name.ts';
import { incrementLinkedLoadRefused } from './metrics.ts';
import { getLogger } from './runtime-logger.ts';
import type { CollaborationPersistence, DocRegistry } from './storage/providers.ts';

export function refusingLinkedLoads(
  persistence: Pick<CollaborationPersistence, 'extension'>,
  registry: Pick<DocRegistry, 'idForName' | 'resolveLinkedPath'>,
  onRefused?: () => void,
): Pick<CollaborationPersistence, 'extension'> {
  const { extension } = persistence;
  const { onLoadDocument } = extension;
  return {
    extension: {
      ...extension,
      async onLoadDocument(payload: onLoadDocumentPayload) {
        const { documentName } = payload;
        if (
          registry.idForName(documentName) === undefined &&
          linkedPath(registry, documentName) !== documentName
        ) {
          incrementLinkedLoadRefused();
          onRefused?.();
          getLogger('brain').warn(
            { event: 'document.linked-load-refused', documentName },
            'refused to load a document name that resolves through a link',
          );
          throw new Error(
            `${documentName} is reached through a link; open the real document instead`,
          );
        }
        return onLoadDocument?.call(extension, payload);
      },
    },
  };
}
