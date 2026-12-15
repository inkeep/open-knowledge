import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { TestContext } from 'vitest';

export async function waitForFirstSync(context: TestContext, ...providers: HocuspocusProvider[]) {
  const { signal } = context;
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const check = () => {
    if (providers.every((provider) => provider.isSynced)) resolve();
  };

  const observations = providers.map((provider) => {
    const transport = provider.configuration.websocketProvider;
    const refusalReasons = new Set<string>();
    let milestone = 'waiting for socket';
    const open = () => {
      milestone = 'socket open';
    };
    const authenticated = () => {
      milestone = 'authenticated';
    };
    const refused = ({ reason }: { reason: string }) => {
      refusalReasons.add(reason);
      milestone = 'authentication refused';
    };
    const closed = () => {
      milestone =
        transport.webSocket?.readyState === WebSocket.OPEN
          ? 'subscription closed'
          : 'socket closed';
    };
    const synced = () => {
      milestone = provider.isSynced ? 'synced' : 'sync deferred';
      check();
    };
    provider.on('open', open);
    provider.on('authenticated', authenticated);
    provider.on('authenticationFailed', refused);
    provider.on('close', closed);
    transport.on('close', closed);
    provider.on('synced', synced);
    if (transport.webSocket?.readyState === WebSocket.OPEN) open();
    if (provider.isAuthenticated) authenticated();
    if (provider.isSynced) milestone = 'synced';
    return {
      provider,
      describe: () => {
        const refusals = refusalReasons.size
          ? `, refusal reasons: ${[...refusalReasons].join(', ')}`
          : '';
        return `${provider.configuration.name} (client ${provider.document.clientID}): ${milestone}, isSynced=${provider.isSynced}${refusals}`;
      },
      dispose: () => {
        provider.off('open', open);
        provider.off('authenticated', authenticated);
        provider.off('authenticationFailed', refused);
        provider.off('close', closed);
        transport.off('close', closed);
        provider.off('synced', synced);
      },
    };
  });

  const abort = () => {
    const pending = observations.filter(({ provider }) => !provider.isSynced);
    const error = new Error(
      `First sync pending: ${pending.map((item) => item.describe()).join('; ')}`,
    );
    context.onTestFailed(() => {
      throw error;
    });
    reject(error);
  };
  signal.addEventListener('abort', abort);
  try {
    check();
    await promise;
  } finally {
    signal.removeEventListener('abort', abort);
    for (const observation of observations) observation.dispose();
  }
}
