const CHANNEL_NAME = 'ok-account-sign-out-v1';
const SIGN_OUT_MESSAGE = 'sign-out';
const SIGN_OUT_SETTLED_MESSAGE = 'sign-out-settled';

export const SIGN_OUT_REQUEST_TIMEOUT_MS = 10_000;

function post(message: string): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  try {
    channel.postMessage(message);
  } finally {
    channel.close();
  }
}

export function broadcastAccountSignOut(): void {
  post(SIGN_OUT_MESSAGE);
}

export function broadcastAccountSignOutSettled(): void {
  post(SIGN_OUT_SETTLED_MESSAGE);
}

export function subscribeAccountSignOut(
  onSignOut: (waitUntilSettled: (withinMs: number) => Promise<void>) => void,
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL_NAME);
  let stopped = false;
  let pending: { readonly settled: Promise<void>; readonly settle: () => void } | null = null;
  const closeWhenIdle = () => {
    if (!stopped || pending !== null) return;
    channel.onmessage = null;
    channel.close();
  };
  const waitUntilSettled = (withinMs: number): Promise<void> => {
    if (pending !== null) return pending.settled;
    const { promise, resolve } = Promise.withResolvers<void>();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timeout);
      pending = null;
      resolve();
      closeWhenIdle();
    };
    timeout = setTimeout(settle, withinMs);
    pending = { settled: promise, settle };
    return promise;
  };
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === SIGN_OUT_SETTLED_MESSAGE) pending?.settle();
    else if (!stopped && event.data === SIGN_OUT_MESSAGE) onSignOut(waitUntilSettled);
  };
  return () => {
    stopped = true;
    closeWhenIdle();
  };
}
