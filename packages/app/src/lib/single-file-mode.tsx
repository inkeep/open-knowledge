import { createContext, type ReactNode, use, useEffect, useLayoutEffect } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { readSharedApiConfig } from '@/lib/api-config';
import { setBrowserSingleFileSession, useServedSingleFile } from '@/lib/local-single-file-host';
import { desktopWindowKind } from '@/lib/note-window-mode';
import '@/lib/desktop-bridge-types';

const SingleFileModeContext = createContext<boolean>(false);

export function SingleFileModeProvider({ children }: { children: ReactNode }) {
  const servedSingleFile = useServedSingleFile();
  const fileLayout = useFileAccess() !== null;
  const browserSession = servedSingleFile && !fileLayout && !window.okDesktop;
  const singleFile = desktopWindowKind() === 'lone-file' || browserSession;

  useEffect(() => {
    if (window.okDesktop || fileLayout) return;
    void readSharedApiConfig().catch(() => {});
  }, [fileLayout]);

  useLayoutEffect(() => {
    setBrowserSingleFileSession(browserSession);
    return () => setBrowserSingleFileSession(false);
  }, [browserSession]);

  return <SingleFileModeContext value={singleFile || fileLayout}>{children}</SingleFileModeContext>;
}

export function useSingleFileMode(): boolean {
  return use(SingleFileModeContext);
}
