import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

test('portable logging preserves errors and circular diagnostic data', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { getLogger } = await import('./runtime-logger.ts');
  const failure = new Error('Durable append failed');
  const diagnostic: { err: Error; self?: unknown } = { err: failure };
  diagnostic.self = diagnostic;
  expect(() => getLogger('persistence').error(diagnostic, 'Append refused')).not.toThrow();
  const [header, logged] = error.mock.calls[0] ?? [];
  expect(header).toEqual({ level: 'error', name: 'persistence', message: 'Append refused' });
  expect(JSON.parse(JSON.stringify(logged.err))).toMatchObject({
    name: 'Error',
    message: 'Durable append failed',
  });
  expect(logged.self).toBe(diagnostic);
});

test('a logged error keeps its message, own fields and cause once serialized', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { getLogger } = await import('./runtime-logger.ts');
  const cause = new TypeError('RPC stub used after being disposed.');
  const failure = Object.assign(new Error('The project read failed.', { cause }), {
    code: 'INTERNAL_SERVER_ERROR',
    status: 500,
  });
  getLogger('bash:crdt-fs').warn({ err: failure, op: 'open' }, 'exec could not read the store');
  const [, logged] = warn.mock.calls[0] ?? [];
  expect(JSON.parse(JSON.stringify(logged))).toMatchObject({
    op: 'open',
    err: {
      name: 'Error',
      message: 'The project read failed.',
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
      cause: { name: 'TypeError', message: 'RPC stub used after being disposed.' },
    },
  });
});

test('a logged error whose cause chain loops is cut at the loop', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { getLogger } = await import('./runtime-logger.ts');
  const first = new Error('first');
  const second = new Error('second', { cause: first });
  first.cause = second;
  getLogger('bash:crdt-fs').warn({ err: first }, 'exec could not read the store');
  const [, logged] = warn.mock.calls[0] ?? [];
  expect(JSON.parse(JSON.stringify(logged))).toMatchObject({
    err: {
      message: 'first',
      cause: { message: 'second', cause: { name: 'SerializedError.CauseCycle' } },
    },
  });
});

test('loggers created before Node initialization use the installed sink', async () => {
  const { getLogger, setRuntimeLoggerFactory } = await import('./runtime-logger.ts');
  const logger = getLogger('workspace');
  const sink = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const factory = vi.fn(() => sink);
  setRuntimeLoggerFactory(factory);
  logger.warn({ document: 'notes' }, 'Retry pending');
  expect(factory).toHaveBeenCalledWith('workspace');
  expect(sink.warn).toHaveBeenCalledWith({ document: 'notes' }, 'Retry pending');
});

test('portable logging drops debug lines unless LOG_LEVEL asks for them', async () => {
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { getLogger } = await import('./runtime-logger.ts');
  const logger = getLogger('sessions');
  vi.stubEnv('LOG_LEVEL', 'info');
  logger.debug({ documentPath: 'notes' }, 'closing session');
  logger.info({ released: 1 }, 'Released idle sessions');
  expect(debug).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledTimes(1);
  vi.stubEnv('LOG_LEVEL', 'debug');
  logger.debug({ documentPath: 'notes' }, 'closing session');
  expect(debug).toHaveBeenCalledWith(
    { level: 'debug', name: 'sessions', message: 'closing session' },
    { docName: 'notes' },
  );
  vi.unstubAllEnvs();
});

test('document events retain their structured log field without changing the input', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { getLogger } = await import('./runtime-logger.ts');
  const event = { documentPath: 'guides/start.md', retired: 1 };
  getLogger('agent-session').info(event, 'Retired detached document sessions');
  expect(info.mock.calls[0]?.[1]).toEqual({ docName: 'guides/start.md', retired: 1 });
  expect(event).toEqual({ documentPath: 'guides/start.md', retired: 1 });
});
