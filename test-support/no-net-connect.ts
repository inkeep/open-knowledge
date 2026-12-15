import { AsyncLocalStorage } from 'node:async_hooks';
import { aroundAll, aroundEach, type RunnerTask } from 'vitest';
import { installNetConnectGuard } from './no-net-connect-guard';
import { isLoopbackHostname } from './no-net-connect-loopback';

export type { DispatcherRequestInit, FetchInit } from './no-net-connect-guard';
export { isLoopbackHostname };

interface BlockScope {
  kind: 'test' | 'file';
  name: string;
  expected: string[];
  unexpected: NetConnectBlockedError[];
  drained: boolean;
}

const activeScope = new AsyncLocalStorage<BlockScope>();
function newScope(kind: BlockScope['kind'], name: string): BlockScope {
  return { kind, name, expected: [], unexpected: [], drained: false };
}

const collectionScope = newScope('file', '<outside a test>');

function scopeFor(task: RunnerTask): BlockScope {
  const names = [task.name];
  for (let suite = task.suite; suite; suite = suite.suite) names.unshift(suite.name);
  return newScope('test', names.join(' > '));
}

function assertNoUnexpectedBlocks(...scopes: BlockScope[]): void {
  const errors: Error[] = [];
  for (const scope of scopes) {
    scope.drained = true;
    errors.push(...scope.unexpected.splice(0));
    const expected = scope.expected.splice(0);
    if (expected.length) {
      errors.push(
        new Error(`Expected network blocks did not occur in ${scope.name}: ${expected.join(', ')}`),
      );
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      errors.map((error) => `${error.name}: ${error.message}`).join('\n'),
    );
  }
}

function reportAfterScope(what: string, scope: BlockScope): void {
  process.stderr.write(
    `[no-net-connect] ${what} for "${scope.name}" after that scope completed. ` +
      'Reported, not enforced: the ledger for that scope was already drained, so nothing ' +
      'fails. Await the work that reaches the network, or move it inside the test.\n',
  );
}

export function expectBlockedNetworkRequest(hostname: string): void {
  const scope = activeScope.getStore();
  if (scope?.kind !== 'test')
    throw new Error('Expected network blocks must be declared inside a test, not suite hooks');
  if (scope.drained) {
    reportAfterScope(`Declared a block for "${hostname}"`, scope);
    return;
  }
  scope.expected.push(hostname.toLowerCase());
}

function recordBlock(hostname: string, scope: BlockScope): NetConnectBlockedError {
  const blocked = new NetConnectBlockedError(hostname, scope.name);
  if (scope.drained) reportAfterScope(`Blocked a request to "${hostname}"`, scope);
  else {
    const expectedIndex = scope.expected.indexOf(hostname.toLowerCase());
    if (expectedIndex >= 0) scope.expected.splice(expectedIndex, 1);
    else scope.unexpected.push(blocked);
  }
  return blocked;
}

export class NetConnectBlockedError extends Error {
  override readonly name = 'NetConnectBlockedError' as const;
  constructor(hostname: string, testName: string) {
    super(
      `Blocked an outbound network request to "${hostname}" from test: ${testName}. ` +
        'Unit tests must be hermetic: only loopback hosts are reachable. Fake the ' +
        'dependency at its seam, or point it at a CLOSED loopback port for a real transport error. ' +
        'Deliberate guard tests must call expectBlockedNetworkRequest(hostname) before the request. ' +
        'Unexpected blocks fail the owning test even when the request error is caught.',
    );
  }
}

const THIS_INSTANCE = Symbol('ok.test.noNetConnect.instance');

export function installNoNetConnect(): void {
  installNetConnectGuard({
    owner: THIS_INSTANCE,
    blockerForRequest: () => {
      const scope = activeScope.getStore() ?? collectionScope;
      return (hostname) => recordBlock(hostname, scope);
    },
  });
}

installNoNetConnect();

aroundEach(async (runTest, { task }) => {
  const scope = scopeFor(task);
  await activeScope.run(scope, async () => {
    try {
      await runTest();
    } finally {
      assertNoUnexpectedBlocks(scope);
    }
  });
});

aroundAll(async (runSuite) => {
  const scope = newScope('file', '<suite hooks>');
  await activeScope.run(scope, async () => {
    try {
      await runSuite();
    } finally {
      assertNoUnexpectedBlocks(scope, collectionScope);
    }
  });
});
