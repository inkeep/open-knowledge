import { useEffect, useState } from 'react';
import type { OkDesktopBridge, OkMenuRendererSnapshot } from './desktop-bridge-types';

export function useNativeMenuSnapshot(bridge: OkDesktopBridge | null, open: boolean) {
  const [snapshot, setSnapshot] = useState<OkMenuRendererSnapshot>();
  useEffect(() => {
    if (!open || !bridge?.menu) return;
    let generation = 0;
    const refresh = () => {
      const attempt = ++generation;
      void bridge.menu.dispatch({ kind: 'query' }).then(
        (answer) => {
          if (generation === attempt) setSnapshot(answer);
        },
        () => {
          if (generation === attempt) setSnapshot(undefined);
        },
      );
    };
    const stop = bridge.spellcheck?.onChanged?.(refresh);
    refresh();
    return () => {
      generation += 1;
      stop?.();
    };
  }, [bridge, open]);
  return snapshot;
}
