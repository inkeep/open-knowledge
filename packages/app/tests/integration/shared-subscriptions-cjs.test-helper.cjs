const assert = require('node:assert/strict');
const { Server } = require('@hocuspocus/server');
const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { WebSocket } = require('ws');
const Y = require('yjs');
async function poll(fn) {
  const end = Date.now() + 10000;
  while (!fn()) {
    if (Date.now() > end) throw Error('CJS convergence deadline');
    await new Promise((r) => setTimeout(r, 20));
  }
}
(async () => {
  const server = new Server({ port: 0, quiet: true });
  await server.listen();
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') throw new Error('Missing CommonJS listener');
  const socket = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${address.port}`,
    WebSocketPolyfill: WebSocket,
    autoConnect: false,
  });
  let opens = 0;
  socket.on('open', () => {
    opens += 1;
  });
  const name = `cjs-${crypto.randomUUID()}`;
  const first = new HocuspocusProvider({
    name,
    websocketProvider: socket,
    document: new Y.Doc(),
    sessionAwareness: true,
  });
  const second = new HocuspocusProvider({
    name,
    websocketProvider: socket,
    document: new Y.Doc(),
    sessionAwareness: true,
  });
  first.attach();
  second.attach();
  void socket.connect();
  try {
    await poll(() => first.isSynced && second.isSynced);
    first.document.getText('source').insert(0, 'CommonJS exact content');
    await poll(() => second.document.getText('source').toString() === 'CommonJS exact content');
    first.detach();
    second.document.getText('source').insert(22, ' survives');
    await poll(
      () =>
        server.hocuspocus.documents.get(name)?.getText('source').toString() ===
        'CommonJS exact content survives',
    );
    assert.equal(opens, 1);
    assert.equal(second.isSynced, true);
    assert.equal(socket.configuration.providerMap.size, 1);
  } finally {
    first.destroy();
    second.destroy();
    socket.destroy();
    await server.destroy();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
