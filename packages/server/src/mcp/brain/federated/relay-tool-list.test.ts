import type { McpServer } from '@modelcontextprotocol/server';
import { expect, onTestFinished, test } from 'vitest';
import { type RuntimeLogger, setRuntimeLoggerFactory } from '../../../runtime-logger.ts';
import { relayToolList } from './relay-tool-list.ts';
import { buildFederatedMcpServer } from './server.ts';

test('each server built without the handler accessor serves its bundled list and warns once', () => {
  const warnings: unknown[] = [];
  const quiet = () => undefined;
  const logger: RuntimeLogger = {
    error: quiet,
    info: quiet,
    debug: quiet,
    warn: (data) => warnings.push(data),
  };
  const previous = setRuntimeLoggerFactory(() => logger);
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const relay = { call: async () => undefined, listTools: async () => ({ tools: [] }) };
  const first = { server: {} } as unknown as McpServer;
  const second = { server: {} } as unknown as McpServer;
  expect(relayToolList(first, { relay })).toBe(first);
  expect(warnings).toEqual([{ event: 'federated.tool-list-relay-unavailable' }]);
  expect(relayToolList(second, { relay })).toBe(second);
  expect(warnings).toHaveLength(2);
});

test('the installed MCP SDK still exposes the tools/list handler the relay wraps', () => {
  const warnings: unknown[] = [];
  const quiet = () => undefined;
  const previous = setRuntimeLoggerFactory(() => ({
    error: quiet,
    info: quiet,
    debug: quiet,
    warn: (data) => warnings.push(data),
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const relay = { call: async () => undefined, listTools: async () => ({ tools: [] }) };
  const brains = { list: async () => [], call: async () => ({ content: [] }) };
  const lifetime = new AbortController();
  onTestFinished(() => lifetime.abort());
  relayToolList(buildFederatedMcpServer('0.0.0', brains, lifetime.signal, { relay }), { relay });
  expect(warnings).toEqual([]);
});
