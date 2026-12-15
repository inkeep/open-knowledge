import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { useEffect, useState } from 'react';

type InstalledClis = Partial<Record<TerminalCli, boolean>>;
type CliProbe = {
  readonly installedClis: InstalledClis;
  readonly lastKnownClis: InstalledClis;
  readonly confirmed: boolean;
  readonly pending: boolean;
};

export function useInstalledCliProbe(): CliProbe {
  const [result, setResult] = useState<CliProbe>({
    installedClis: {},
    lastKnownClis: {},
    confirmed: false,
    pending: true,
  });
  useEffect(() => {
    const terminal = window.okDesktop?.terminal;
    if (typeof terminal?.cliInstalledMap !== 'function') {
      setResult({ installedClis: {}, lastKnownClis: {}, confirmed: false, pending: false });
      return;
    }
    let generation = 0;
    const probe = () => {
      const request = ++generation;
      setResult((previous) => ({ ...previous, pending: true }));
      void terminal
        .cliInstalledMap()
        .then((map) => {
          if (request === generation)
            setResult((previous) => ({
              installedClis: map,
              lastKnownClis: { ...previous.lastKnownClis, ...map },
              confirmed: true,
              pending: false,
            }));
        })
        .catch((err) => {
          if (request === generation)
            setResult((previous) => ({ ...previous, confirmed: false, pending: false }));
          console.warn('[terminal] cliInstalledMap probe failed:', err);
        });
    };
    probe();
    window.addEventListener('focus', probe);
    return () => {
      generation++;
      window.removeEventListener('focus', probe);
    };
  }, []);
  return result;
}

export function useInstalledClis(): InstalledClis {
  return useInstalledCliProbe().installedClis;
}
