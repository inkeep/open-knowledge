import { startKeepalive as defaultStartKeepalive } from '@inkeep/openknowledge-core/keepalive';
import '@/lib/desktop-bridge-types';
import { useEffect, useRef } from 'react';
import { localPageServer } from './brain-scope';
import { nameLocalBrainSocket } from './local-brain-request';

export function keepaliveBaseFromCollabUrl(collabUrl: string | null): string | undefined {
  if (!collabUrl) return undefined;
  const url = URL.parse(collabUrl);
  if (url === null) return collabUrl;
  const base = collabUrl.split(/[?#]/, 1)[0].replace(/\/collab\/?$/, '');
  url.search = '';
  nameLocalBrainSocket(url, localPageServer());
  return base + url.search;
}

export interface UseServerKeepaliveOptions {
  startKeepalive?: typeof defaultStartKeepalive;
  isElectronHost?: () => boolean;
}

function defaultIsElectronHost(): boolean {
  return window.okDesktop !== undefined;
}

export function useServerKeepalive(
  collabUrl: string | null,
  options?: UseServerKeepaliveOptions,
): void {
  const collabUrlRef = useRef(collabUrl);
  const optionsRef = useRef(options);

  useEffect(() => {
    collabUrlRef.current = collabUrl;
  }, [collabUrl]);

  useEffect(() => {
    if (collabUrl === null) return;
    const start = optionsRef.current?.startKeepalive ?? defaultStartKeepalive;
    const isElectronHost = optionsRef.current?.isElectronHost ?? defaultIsElectronHost;
    if (isElectronHost()) return;
    const handle = start({
      resolveWsUrl: async () => keepaliveBaseFromCollabUrl(collabUrlRef.current),
    });
    return () => handle.close();
  }, [collabUrl]);
}
