import type { HocuspocusProvider } from '@hocuspocus/provider';
import { type ReactNode, use, useLayoutEffect, useState } from 'react';
import { useProperties } from '@/components/PropertyContext';
import { useDocConflict } from '@/hooks/use-conflicts';
import { isCloudHost } from '@/lib/brain-capabilities';
import { useDeckSource } from '@/lib/use-deck-source';
import { useSyncStatus } from '@/presence/use-sync-status';
import { DocumentPageActions } from './DocumentPageActions';
import type { EditorMode } from './EditorPane';
import type { PageActionHost } from './page-action-fold';
import { BeginPageActionContext, PageActionPopupContext } from './page-action-interaction';
import { DocumentExport } from './publish/PageExportActions';
import { DocumentShare } from './share/DocumentShare';

function useShareLabel(header: HTMLDivElement, cloud: boolean, held: boolean): boolean {
  const [labelled, setLabelled] = useState(true);
  useLayoutEffect(() => {
    if (!cloud || held) return;
    const row = header.closest(
      '[data-stacked-pane-header], [data-editor-pane-tabs], [data-editor-header]',
    );
    if (row === null) return;
    const measure = () => {
      const rem = Number.parseFloat(getComputedStyle(row.ownerDocument.documentElement).fontSize);
      setLabelled(row.getBoundingClientRect().width >= 40 * rem);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row, { box: 'border-box' });
    return () => observer.disconnect();
  }, [header, cloud, held]);
  return labelled;
}

export function EditorToolbar({
  documentPath,
  provider,
  isSourceMode,
  onModeChange,
  onFind,
  host,
  held,
  phone,
  panelToggle,
}: {
  documentPath: string;
  provider: HocuspocusProvider;
  isSourceMode: boolean;
  onModeChange: (mode: EditorMode) => void;
  onFind: () => void;
  host: PageActionHost;
  held: boolean;
  phone?: boolean;
  panelToggle?: ReactNode;
}) {
  const { requestAddProperty } = useProperties();
  const deckSource = useDeckSource(provider, documentPath);
  const effectiveSourceMode = isSourceMode || deckSource.forcesSource;
  const syncStatus = useSyncStatus(provider);
  const conflict = useDocConflict(documentPath);
  const begin = use(BeginPageActionContext);
  const shareLabelled = useShareLabel(host.element, isCloudHost(), held);
  if (conflict !== null) return null;

  return (
    <PageActionPopupContext value={() => begin?.(host.element)}>
      <DocumentShare documentPath={documentPath} provider={provider} labelled={shareLabelled}>
        {(sharing) => (
          <DocumentPageActions
            header={host.element}
            held={held}
            paneSlot={host.slot}
            deckSourceOnly={deckSource.isLiveDeck}
            activePath={documentPath}
            activeProvider={provider}
            isSourceMode={effectiveSourceMode}
            sourceDisabled={syncStatus !== 'connected' && syncStatus !== 'synced'}
            onModeChange={(mode) => deckSource.chooseMode(mode, onModeChange)}
            showAddPropertyButton={!effectiveSourceMode}
            onAddProperty={() => requestAddProperty(documentPath)}
            sharing={sharing}
            onFind={onFind}
            phone={phone}
            panelToggle={panelToggle}
            renderExport={(menu) => (
              <DocumentExport
                documentPath={documentPath}
                provider={provider}
                printable={!deckSource.isLiveDeck}
                menu={menu}
              />
            )}
          />
        )}
      </DocumentShare>
    </PageActionPopupContext>
  );
}
