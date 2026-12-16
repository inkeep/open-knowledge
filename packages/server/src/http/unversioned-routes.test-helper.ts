type UnversionedRouteKind = 'protocol' | 'test-hook';

export interface UnversionedRoute {
  readonly path: string;
  readonly kind: UnversionedRouteKind;
  readonly profile?: 'test';
  readonly reason: string;
}

const TEST_HOOK = 'test hook, mounted only with enableTestRoutes';
const WEBSOCKET = 'WebSocket upgrade';

export const UNVERSIONED_ROUTES: readonly UnversionedRoute[] = [
  { path: '/api/test-rescan-backlinks', kind: 'test-hook', profile: 'test', reason: TEST_HOOK },
  { path: '/api/test-rescan-files', kind: 'test-hook', profile: 'test', reason: TEST_HOOK },
  { path: '/api/test-reset', kind: 'test-hook', profile: 'test', reason: TEST_HOOK },
  { path: '/api/test-settle', kind: 'test-hook', profile: 'test', reason: TEST_HOOK },
  { path: '/brain-mcp', kind: 'protocol', reason: 'brain MCP Streamable HTTP' },
  { path: '/collab', kind: 'protocol', reason: WEBSOCKET },
  {
    path: '/collab/__attach_probe__',
    kind: 'protocol',
    reason: `${WEBSOCKET} the desktop opens to check that a server accepts collaboration`,
  },
  { path: '/collab/keepalive', kind: 'protocol', reason: WEBSOCKET },
  { path: '/collab/thread', kind: 'protocol', reason: WEBSOCKET },
  { path: '/healthz', kind: 'protocol', reason: 'liveness probe' },
  {
    path: '/mcp',
    kind: 'protocol',
    reason: 'legacy MCP Streamable HTTP, the D5 forwarding target',
  },
];

export function unversionedRouteProblems(exceptions: readonly UnversionedRoute[]): string[] {
  const problems: string[] = [];
  exceptions.forEach((exception, index) => {
    const previous = exceptions[index - 1];
    if (previous !== undefined && previous.path >= exception.path)
      problems.push(`UNVERSIONED_ROUTES is not sorted and unique at ${exception.path}`);
    if (exception.reason.trim() === '')
      problems.push(`UNVERSIONED_ROUTES entry ${exception.path} has no reason`);
    if ((exception.kind === 'test-hook') !== (exception.profile === 'test'))
      problems.push(
        `UNVERSIONED_ROUTES entry ${exception.path}: a test hook, and only a test hook, is profile 'test'`,
      );
  });
  return problems;
}
