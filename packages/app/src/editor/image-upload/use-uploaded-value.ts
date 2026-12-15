import { useEffect, useRef } from 'react';
import type { UploadPathFollow } from './upload-file.ts';

export interface UploadedValue {
  follow(): UploadPathFollow;
  set(url: string): void;
}

export function useUploadedValue(
  value: string | undefined,
  commit: (url: string) => void,
): UploadedValue {
  const own = useRef<string | null>(null);
  const latestCommit = useRef(commit);
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    latestCommit.current = commit;
  });

  useEffect(() => {
    if (value !== own.current) own.current = null;
  }, [value]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const set = (url: string): void => {
    own.current = url;
    latestCommit.current(url);
  };
  return {
    follow: () => ({
      signal: lifetime.current?.signal ?? AbortSignal.abort(),
      onMoved: (fromUrl, toUrl) => {
        if (own.current === fromUrl) set(toUrl);
      },
    }),
    set,
  };
}
