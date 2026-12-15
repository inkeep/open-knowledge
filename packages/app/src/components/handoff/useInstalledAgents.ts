import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core/handoff';
import { useEffect, useRef, useState } from 'react';
import { isCloudHost } from '@/lib/brain-capabilities';
import {
  createProbeCoordinator,
  initialTargetStates,
  type ProbeDeps,
  type ProbeHandle,
  probeViaElectron,
  probeViaLocalApi,
  type SchemeStates,
} from '@/lib/handoff/install-detect';
import { localServerOrigin } from '@/lib/local-api-client';
import '@/lib/desktop-bridge-types';

export function isElectronHostDefault(
  windowLike: { okDesktop?: unknown } | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
): boolean {
  return windowLike?.okDesktop != null;
}

export function defaultProbeDeps(): ProbeDeps | null {
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  if (bridge) {
    const detector = (scheme: string) => bridge.shell.detectProtocol(scheme);
    return {
      probe: (): Promise<SchemeStates> => probeViaElectron({ detectProtocol: detector }),
      isElectronHost: () => true,
      now: Date.now,
    };
  }
  if (isCloudHost() || localServerOrigin() === undefined) return null;
  return {
    probe: (): Promise<SchemeStates> => probeViaLocalApi(),
    isElectronHost: () => false,
    now: Date.now,
  };
}

interface UseInstalledAgentsResult {
  states: Record<HandoffTarget, InstallState>;
  detects: boolean;
  refresh: () => Promise<void>;
}

export function useInstalledAgents(): UseInstalledAgentsResult {
  const [states, setStates] = useState<Record<HandoffTarget, InstallState>>(() =>
    initialTargetStates({ isElectronHost: isElectronHostDefault(), now: Date.now }),
  );
  const [probeDeps] = useState(defaultProbeDeps);
  const handleRef = useRef<ProbeHandle | null>(null);

  useEffect(() => {
    if (probeDeps === null) return;
    const handle = createProbeCoordinator(probeDeps);
    handleRef.current = handle;
    const unsub = handle.subscribe(setStates);
    void handle.probe();
    const onFocus = () => {
      void handle.probe();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      unsub();
      handle.cancel();
      handleRef.current = null;
    };
  }, [probeDeps]);

  return {
    states,
    detects: probeDeps !== null,
    refresh: () => handleRef.current?.probe() ?? Promise.resolve(),
  };
}
