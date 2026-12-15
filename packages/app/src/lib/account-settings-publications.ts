const CHANNEL_NAME = 'ok-account-settings-v2';

export function publishAccountSettings(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  try {
    channel.postMessage({ changed: true });
  } finally {
    channel.close();
  }
}

export function watchAccountSettingsPublications(onPublished: () => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = () => onPublished();
  return () => channel.close();
}
