import { readFileSync } from 'node:fs';

type ApiExceptionKind = 'protocol' | 'config' | 'bytes' | 'test-hook';

export interface ApiException {
  readonly path: string;
  readonly kind: ApiExceptionKind;
  readonly profile?: 'test';
  readonly reason: string;
}

const TEST_HOOK = 'test hook, mounted only with enableTestRoutes';
const WEBSOCKET = 'WebSocket upgrade';
const BOOTSTRAP = 'typed Hono connection bootstrap (D9)';

export const API_EXCEPTIONS: readonly ApiException[] = [
  { path: '/api/config', kind: 'config', reason: BOOTSTRAP },
  {
    path: '/api/server-info',
    kind: 'config',
    reason: `${BOOTSTRAP}, getProjectServerInfo in brain-api-contract.ts on the folder host and in Cloud`,
  },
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

export function exceptionSetProblems(exceptions: readonly ApiException[]): string[] {
  const problems: string[] = [];
  exceptions.forEach((exception, index) => {
    const previous = exceptions[index - 1];
    if (previous !== undefined && previous.path >= exception.path)
      problems.push(`API_EXCEPTIONS is not sorted and unique at ${exception.path}`);
    if (exception.reason.trim() === '')
      problems.push(`API_EXCEPTIONS entry ${exception.path} has no reason`);
    if ((exception.kind === 'test-hook') !== (exception.profile === 'test'))
      problems.push(
        `API_EXCEPTIONS entry ${exception.path}: a test hook, and only a test hook, is profile 'test'`,
      );
  });
  return problems;
}

const API_PENDING_MIGRATION_FILE = new URL('./api-pending-migration.txt', import.meta.url);

export function parsePendingMigration(text: string): {
  readonly paths: readonly string[];
  readonly problems: readonly string[];
} {
  const problems: string[] = [];
  if (text.includes('\r')) problems.push('carriage return: use LF line endings');
  if (!text.endsWith('\n')) problems.push('missing trailing newline');
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  let previous: string | undefined;
  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    if (!/^\/api\/\S+$/.test(line)) {
      problems.push(`line ${lineNumber} is not one /api path template: ${JSON.stringify(line)}`);
      return;
    }
    if (previous === line) {
      problems.push(`duplicate at line ${lineNumber}: ${line}`);
    } else if (previous !== undefined && previous > line) {
      problems.push(`not sorted at line ${lineNumber}: ${line} follows ${previous}`);
    }
    previous = line;
  });
  return { paths: lines.filter((line) => line !== ''), problems };
}

export function readPendingMigration(): ReturnType<typeof parsePendingMigration> {
  return parsePendingMigration(readFileSync(API_PENDING_MIGRATION_FILE, 'utf-8'));
}

const API_PENDING_MIGRATION_FLOOR_FILE = new URL(
  './api-pending-migration.floor.json',
  import.meta.url,
);

export function readPendingMigrationFloor(): unknown {
  return JSON.parse(readFileSync(API_PENDING_MIGRATION_FLOOR_FILE, 'utf-8'));
}
