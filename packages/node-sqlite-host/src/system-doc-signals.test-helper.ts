import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  CC1DerivedViewPayloadSchema,
  type DerivedViewChannel,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import * as Y from 'yjs';

const SIGNAL_WAIT_MS = 10_000;

export interface SystemDocSignals {
  next(channel: DerivedViewChannel): Promise<void>;
  close(): void;
}

export function connectSystemDoc(serverUrl: string): Promise<SystemDocSignals> {
  const waiters = new Map<DerivedViewChannel, Set<() => void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let provider: HocuspocusProvider | undefined;
  const signals: SystemDocSignals = {
    next: (channel) =>
      new Promise((resolve, reject) => {
        const waiting = waiters.get(channel) ?? new Set();
        waiters.set(channel, waiting);
        const timer = setTimeout(() => {
          timers.delete(timer);
          waiting.delete(arrived);
          reject(new Error(`No ${channel} signal arrived within ${SIGNAL_WAIT_MS} ms`));
        }, SIGNAL_WAIT_MS);
        timers.add(timer);
        const arrived = () => {
          clearTimeout(timer);
          timers.delete(timer);
          resolve();
        };
        waiting.add(arrived);
      }),
    close: () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      provider?.destroy();
    },
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signals.close();
      reject(new Error(`${SYSTEM_DOC_NAME} did not sync within ${SIGNAL_WAIT_MS} ms`));
    }, SIGNAL_WAIT_MS);
    provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${serverUrl.replace(/^http/, 'ws')}/collab`,
      name: SYSTEM_DOC_NAME,
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        const message = CC1DerivedViewPayloadSchema.safeParse(JSON.parse(payload));
        if (!message.success) return;
        const waiting = waiters.get(message.data.ch);
        waiters.delete(message.data.ch);
        for (const arrived of waiting ?? []) arrived();
      },
      onSynced: () => {
        clearTimeout(timer);
        resolve(signals);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        signals.close();
        reject(new Error(`${SYSTEM_DOC_NAME} was refused: ${reason}`));
      },
    });
  });
}
