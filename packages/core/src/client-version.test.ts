import { describe, expect, test } from 'vitest';
import {
  APP_CONNECTION_TYPES,
  agentConnectionType,
  appScreenConnectionType,
  CLIENT_RUNTIME_VERSION_FALLBACK,
  CLIENT_VERSION_HEADER,
  CONNECTION_TYPE_ATTRIBUTE,
  clientVersionHeaders,
  clientVersionTokenFields,
  isDesktopChatConnection,
  parseConnectionType,
  readConnectionType,
  SERVER_CONNECTION_TYPES,
} from './client-version.ts';
import { FRAGMENT_FORMAT_VERSION, PROTOCOL_VERSION } from './protocol-version.ts';

describe('the app screen', () => {
  test('the Desktop window is desktop and a browser tab is browser', () => {
    expect(appScreenConnectionType(true)).toBe('desktop');
    expect(appScreenConnectionType(false)).toBe('browser');
  });
});

describe('server-side connection type reader for telemetry', () => {
  test('every type a client sends reads back unchanged', () => {
    for (const type of [...APP_CONNECTION_TYPES, 'browser'] as const)
      expect(readConnectionType(type)).toBe(type);
  });

  test('a request with no type has none', () => {
    expect(readConnectionType(undefined)).toBeUndefined();
    expect(readConnectionType('')).toBeUndefined();
  });

  test('an unrecognized or server-only value collapses to unknown instead of passing through', () => {
    for (const value of ['made-up', 'embedded:cursor', 'cloud_mcp', 'system'])
      expect(readConnectionType(value)).toBe('unknown');
  });

  test('the shared attribute key is ok.connection_type', () => {
    expect(CONNECTION_TYPE_ATTRIBUTE).toBe('ok.connection_type');
  });
});

describe('connection type', () => {
  test('an agent names how it reached OpenKnowledge and whether a desktop chat launched it', () => {
    expect(agentConnectionType({}, 'mcp')).toBe('local_mcp');
    expect(agentConnectionType({}, 'cli')).toBe('cli');
    expect(agentConnectionType({ OPENKNOWLEDGE_HOSTED_AGENT: '1' }, 'mcp')).toBe('desktop_acp_mcp');
    expect(agentConnectionType({ OPENKNOWLEDGE_HOSTED_AGENT: '1' }, 'cli')).toBe('desktop_acp_cli');
    expect(agentConnectionType({ OPENKNOWLEDGE_DESKTOP_TERMINAL: '1' }, 'mcp')).toBe(
      'desktop_terminal_mcp',
    );
    expect(agentConnectionType({ OPENKNOWLEDGE_DESKTOP_TERMINAL: '1' }, 'cli')).toBe(
      'desktop_terminal_cli',
    );
  });

  test('only the desktop chat values count as a desktop chat', () => {
    expect(isDesktopChatConnection('desktop_acp_mcp')).toBe(true);
    expect(isDesktopChatConnection('desktop_acp_cli')).toBe(true);
    for (const other of ['local_mcp', 'cli', 'cloud_mcp', 'desktop', undefined])
      expect(isDesktopChatConnection(other)).toBe(false);
  });

  test('a caller can claim only the types our own apps send', () => {
    for (const type of [...APP_CONNECTION_TYPES, 'browser'])
      expect(parseConnectionType(type)).toBe(type);
    expect(parseConnectionType(undefined)).toBeUndefined();
    for (const bad of ['mcp', 'ok-cli', 'made-up', '', 'api', 'desktop_editor'])
      expect(parseConnectionType(bad)).toBe('invalid');
  });

  test('a type only the server sets is invalid when a caller sends it', () => {
    for (const type of SERVER_CONNECTION_TYPES) expect(parseConnectionType(type)).toBe('invalid');
  });
});

describe('client-version v1 wire contract', () => {
  test('PROTOCOL_VERSION is a positive integer', () => {
    expect(Number.isInteger(PROTOCOL_VERSION)).toBe(true);
    expect(PROTOCOL_VERSION).toBeGreaterThan(0);
  });

  test('header names are the locked lowercase set', () => {
    expect(CLIENT_VERSION_HEADER).toEqual({
      protocol: 'openknowledge-client-protocol',
      runtime: 'openknowledge-client-runtime',
    });
  });

  test('clientVersionHeaders stringifies protocol and carries runtime + connection type', () => {
    const headers = clientVersionHeaders({ connectionType: 'desktop', runtimeVersion: '0.8.1' });
    expect(headers).toEqual({
      'openknowledge-client-protocol': String(PROTOCOL_VERSION),
      'openknowledge-client-runtime': '0.8.1',
      'openknowledge-connection-type': 'desktop',
    });
    expect(typeof headers['openknowledge-client-protocol']).toBe('string');
  });

  test('clientVersionTokenFields keeps protocol as a JSON number', () => {
    const fields = clientVersionTokenFields({ connectionType: 'browser', runtimeVersion: '0.8.1' });
    expect(fields).toEqual({
      clientProtocolVersion: PROTOCOL_VERSION,
      clientFragmentFormat: FRAGMENT_FORMAT_VERSION,
      clientRuntimeVersion: '0.8.1',
      clientConnectionType: 'browser',
    });
    expect(typeof fields.clientProtocolVersion).toBe('number');
  });

  test('runtime sentinel matches the server readRuntimeVersion fallback', () => {
    expect(CLIENT_RUNTIME_VERSION_FALLBACK).toBe('0.0.0-unknown');
  });
});
