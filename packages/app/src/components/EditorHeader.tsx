// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { REDUCED_CHROME_HEADER_HEIGHT } from '@inkeep/openknowledge-core/constants/chrome';
import { type CSSProperties, type ReactNode, Suspense } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { shouldShowAppMenubar } from '@/components/app-menubar-gate';
import { Separator } from '@/components/ui/base-separator';
import { useDocumentContext } from '@/editor/DocumentContext';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { isNoteWindow } from '@/lib/note-window-mode';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { cn } from '@/lib/utils';
import { EditorBreadcrumb } from './EditorBreadcrumb';

const AppMenubar = lazyWithPreload(() =>
  import('@/components/AppMenubar').then((m) => ({ default: m.AppMenubar })),
);

interface EditorHeaderProps {
  children?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  noteModeToggle?: ReactNode;
  fileActionsRef?: (host: HTMLDivElement | null) => void;
}

interface ReducedChromeZonesProps {
  singleFile: boolean;
  isElectronHost: boolean;
  trailing?: ReactNode;
  noteModeToggle?: ReactNode;
}

function ReducedChromeZones({
  singleFile,
  isElectronHost,
  trailing,
  noteModeToggle,
}: ReducedChromeZonesProps) {
  const { activeDocName } = useDocumentContext();
  const appMenubar = shouldShowAppMenubar() ? (
    <Suspense fallback={null}>
      <AppMenubar />
    </Suspense>
  ) : null;

  return (
    <>
      <div
        data-electron-drag={isElectronHost ? '' : undefined}
        data-editor-header-leading-actions=""
        className={cn(
          'absolute inset-y-0 left-0 z-20 flex max-w-[calc(50%-4rem)] items-center gap-1 overflow-hidden px-3',
          isElectronHost && '[-webkit-app-region:drag] left-[var(--ok-titlebar-reserve-left,1rem)]',
        )}
      >
        {singleFile && appMenubar}
        <EditorBreadcrumb docName={activeDocName} includeCurrentPage />
      </div>

      {noteModeToggle ? (
        <div
          data-note-window-mode-toggle=""
          className="absolute inset-y-0 left-1/2 z-30 flex -translate-x-1/2 items-center [-webkit-app-region:no-drag]"
        >
          {noteModeToggle}
        </div>
      ) : null}

      <div
        data-electron-drag={isElectronHost ? '' : undefined}
        data-editor-header-actions=""
        className={cn(
          'absolute inset-y-0 right-0 z-20 flex items-center justify-end gap-2 ps-3 pe-3',
          isElectronHost &&
            '[-webkit-app-region:drag] [&_button]:[-webkit-app-region:no-drag] [&_a]:[-webkit-app-region:no-drag]',
          isElectronHost && 'mr-[var(--ok-titlebar-reserve-right,0px)]',
        )}
      >
        {trailing}
      </div>
    </>
  );
}

const TRAILING_WIDTH_CLASS =
  '@[15rem]/editor-header:[--editor-header-trailing-width:2.25rem] pointer-coarse:@[15rem]/editor-header:[--editor-header-trailing-width:3rem]';

export function EditorHeader({
  children,
  leading,
  trailing,
  noteModeToggle,
  fileActionsRef,
}: EditorHeaderProps) {
  const singleFile = useSingleFileMode();
  const noteWindow = isNoteWindow();
  const { activeDocName } = useDocumentContext();
  const fileLayout = useFileAccess() !== null;
  const reducedChrome = noteWindow;
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;

  return (
    <header
      data-editor-header=""
      data-dock-handle=""
      data-electron-drag={isElectronHost ? '' : undefined}
      style={
        reducedChrome
          ? ({ '--ok-reduced-chrome-header-height': REDUCED_CHROME_HEADER_HEIGHT } as CSSProperties)
          : undefined
      }
      className={cn(
        'relative flex shrink-0 items-center @container/editor-header',
        reducedChrome
          ? 'h-[var(--ok-reduced-chrome-header-height)]'
          : 'h-11 has-[[data-stacked-pane-header]:not([data-tabless-pane-header])]:h-22',
        'bg-background',
        isElectronHost && '[-webkit-app-region:drag]',
      )}
    >
      <div
        data-electron-drag={isElectronHost ? '' : undefined}
        data-editor-header-tabs=""
        className={cn(
          'flex h-full min-w-0',
          singleFile && !reducedChrome
            ? 'peer flex-1 ps-2'
            : 'w-[var(--editor-header-tabs-width,100%)] overflow-hidden',
          isElectronHost && '[-webkit-app-region:drag]',
          !singleFile && !reducedChrome && trailing != null && TRAILING_WIDTH_CLASS,
        )}
      >
        {reducedChrome || leading == null ? null : (
          <div
            data-editor-header-leading=""
            className="hidden shrink-0 items-center ps-2 @[15rem]/editor-header:flex"
          >
            {leading}
          </div>
        )}
        {singleFile ? (
          <div ref={fileActionsRef} className="flex min-w-0 flex-1 items-center">
            <div className="flex min-w-[8rem] flex-1">
              <EditorBreadcrumb
                docName={activeDocName}
                includeCurrentPage
                emphasizeCurrentPage={!fileLayout}
                showFolders={!fileLayout}
                prioritizeCurrentPage
              />
            </div>
          </div>
        ) : (
          children
        )}
      </div>

      {reducedChrome || trailing == null ? null : (
        <div
          data-editor-header-trailing=""
          data-electron-drag={isElectronHost ? '' : undefined}
          className={cn(
            'z-10 hidden items-center pe-2 @[15rem]/editor-header:flex',
            singleFile
              ? 'shrink-0 peer-has-[[data-document-page-actions]_button]:[&>[data-slot=separator]]:block'
              : 'absolute inset-y-0 end-0',
            isElectronHost &&
              '[-webkit-app-region:drag] [&_button]:[-webkit-app-region:no-drag] [&_a]:[-webkit-app-region:no-drag]',
          )}
        >
          <Separator
            orientation="vertical"
            className={cn(
              'me-1 h-4 data-vertical:self-center',
              singleFile ? 'hidden' : 'absolute -start-px',
            )}
          />
          {trailing}
        </div>
      )}

      {reducedChrome && (
        <ReducedChromeZones
          singleFile={singleFile}
          isElectronHost={isElectronHost}
          trailing={trailing}
          noteModeToggle={noteModeToggle}
        />
      )}
    </header>
  );
}
