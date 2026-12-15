import { useEffect } from 'react';
import { useDocumentContext } from './DocumentContext';
import { installBackgroundThrottleReporter } from './install-background-throttle-reporter';

export function BackgroundThrottleReporter(): null {
  const { providerPool: pool } = useDocumentContext();

  useEffect(() => {
    if (pool === null) return;
    const bridge = window.okDesktop;
    const notify = bridge?.editor?.notifyBackgroundThrottle;
    if (typeof notify !== 'function') return;
    return installBackgroundThrottleReporter({
      hasAnyUnsyncedWork: () => pool.hasAnyUnsyncedWork(),
      addUnsyncedWorkListener: (cb) => pool.addUnsyncedWorkListener(cb),
      report: (signal) => notify(signal),
    });
  }, [pool]);

  return null;
}
