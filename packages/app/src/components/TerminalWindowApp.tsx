import { useQueryClient } from '@tanstack/react-query';
import { useTheme } from 'next-themes';
import { useEffect, useState } from 'react';
import { readSessionAgainOnSignals } from '@/cloud-web/desktop-window/start-desktop-window';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { SessionsHost } from './SessionsHost';
import { useLiveXtermTheme } from './use-live-xterm-theme';

interface TerminalWindowAppProps {
  readonly bridge: OkDesktopBridge;
}

export function TerminalWindowApp({ bridge }: TerminalWindowAppProps) {
  const queries = useQueryClient();
  useEffect(() => readSessionAgainOnSignals(queries), [queries]);
  const { resolvedTheme } = useTheme();
  const xtermTheme = useLiveXtermTheme(resolvedTheme);
  const installedClis = useInstalledClis();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);

  return (
    <>
      <ShellAccountSettings>{null}</ShellAccountSettings>
      <div
        ref={setContainer}
        className="flex h-screen min-h-0 flex-col"
        style={{ backgroundColor: xtermTheme.background }}
      />
      <SessionsHost
        bridge={bridge}
        surface="terminal-window"
        terminalCapable
        visible
        onVisibleChange={(nextVisible: boolean) => {
          if (!nextVisible) window.close();
        }}
        installedClis={installedClis}
        container={container}
        isShowing
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}
