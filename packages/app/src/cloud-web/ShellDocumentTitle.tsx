import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';
import { useLingui } from '@lingui/react/macro';
import { createContext, type ReactNode, useState } from 'react';
import { useShownBrainName } from '@/lib/shown-brain-listing';
import { useRouteFileAccess } from './file-access';
import { ACCOUNT_SETTINGS_PAGES } from './settings-sections';
import { usePresentedRoute, useShellLocation } from './use-shell-location';

export const SetEditorTitleContext = createContext<((title: string | null) => void) | null>(null);

export function ShellDocumentTitle({
  children,
  desktopWindow,
}: {
  children: ReactNode;
  desktopWindow: boolean;
}) {
  const file = useRouteFileAccess();
  const [editorTitle, setEditorTitle] = useState<string | null>(null);
  return (
    <SetEditorTitleContext value={desktopWindow ? null : setEditorTitle}>
      {file === null && <BrainDocumentTitle editorTitle={editorTitle} />}
      {children}
    </SetEditorTitleContext>
  );
}

function BrainDocumentTitle({ editorTitle }: { editorTitle: string | null }) {
  const { t } = useLingui();
  const location = useShellLocation();
  const presented = usePresentedRoute();
  const accountPage = ACCOUNT_SETTINGS_PAGES.find((page) => page.path === presented.pagePath);
  const shownName = useShownBrainName();
  const onLocalBrain = presented.place.kind === 'local-brain';
  const parts = [
    accountPage === undefined ? (location.settings ? t`Settings` : null) : t(accountPage.label),
    editorTitle,
    onLocalBrain ? shownName : (location.brainName ?? location.brainAlias),
    location.workspaceName ?? location.workspaceAlias,
    PRODUCT_NAME,
  ].filter((part) => part !== null);
  return <title>{parts.join(' · ')}</title>;
}
