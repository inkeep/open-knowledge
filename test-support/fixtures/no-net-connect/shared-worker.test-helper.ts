import { request } from 'node:http';
import type { LookupFunction } from 'node:net';
import { expect, test } from 'vitest';
import type { expectBlockedNetworkRequest } from '../../no-net-connect';

const resolveToLoopback: LookupFunction = (_hostname, options, callback) => {
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
};

export function defineSwallowedNodeHttpBlockTest(): void {
  test('swallowed node:http block in a shared worker fails', async () => {
    const error = await new Promise<unknown>((resolve) => {
      const outgoing = request({
        hostname: 'shared-worker.invalid',
        port: 4,
        lookup: resolveToLoopback,
      });
      outgoing.once('error', resolve);
      outgoing.end();
    });
    expect(error).toBeInstanceOf(Error);
  });
}

export function defineSwallowedFetchBlockTest(): void {
  test('swallowed fetch block in a shared worker fails', async () => {
    const error = await fetch('https://shared-worker-fetch.invalid/resource').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
  });
}

export function defineDeclaredFetchBlockTest(
  declareBlock: typeof expectBlockedNetworkRequest,
): void {
  test('declared fetch block in a shared worker passes', async () => {
    declareBlock('shared-worker-declared.invalid');
    const error = await fetch('https://shared-worker-declared.invalid/resource').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
  });
}
