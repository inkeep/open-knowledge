import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { useSyncExternalStore } from 'react';
import { documentLineageId } from '@/editor/extensions/doc-context';

function read(provider: HocuspocusProvider | null): string | null {
  return provider === null ? null : documentLineageId(provider.document);
}

export function useCommentDocumentId(provider: HocuspocusProvider | null): string | null {
  return useSyncExternalStore(
    (listener) => {
      if (provider === null) return () => {};
      const lifecycle = provider.document.getMap(LIFECYCLE_ROOT);
      lifecycle.observe(listener);
      return () => lifecycle.unobserve(listener);
    },
    () => read(provider),
    () => null,
  );
}
