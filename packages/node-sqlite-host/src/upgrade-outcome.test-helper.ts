import { WebSocket } from 'ws';

export function upgradeOutcome(
  baseUrl: string,
  path: string,
  origin?: string,
): Promise<'open' | 'refused'> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `${baseUrl.replace('http:', 'ws:')}${path}`,
      origin === undefined ? {} : { origin },
    );
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timed out waiting for the ${path} upgrade outcome`));
    }, 5_000);
    const settle = (outcome: 'open' | 'refused') => {
      clearTimeout(timer);
      ws.terminate();
      resolve(outcome);
    };
    ws.once('open', () => settle('open'));
    ws.once('unexpected-response', () => settle('refused'));
    ws.once('error', () => settle('refused'));
  });
}
