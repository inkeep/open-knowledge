import type { onLoadDocumentPayload } from '@hocuspocus/server';
import { linkedPath } from './brain-document-name.ts';
import { incrementLinkedLoadRefused } from './metrics.ts';
import { documentPathOfRoom } from './room-name.ts';
import { getLogger } from './runtime-logger.ts';
import type { CollaborationPersistence, DocRegistry } from './storage/providers.ts';

export function refusingLinkedLoads(
  persistence: Pick<CollaborationPersistence, 'extension'>,
  registry: Pick<DocRegistry, 'idForPath' | 'resolveLinkedPath'>,
  onRefused?: () => void,
): Pick<CollaborationPersistence, 'extension'> {
  const { extension } = persistence;
  const { onLoadDocument } = extension;
  return {
    extension: {
      ...extension,
      async onLoadDocument(payload: onLoadDocumentPayload) {
        const { documentName } = payload;
        const path = documentPathOfRoom(documentName);
        if (
          path !== undefined &&
          registry.idForPath(path) === undefined &&
          linkedPath(registry, path) !== path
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
