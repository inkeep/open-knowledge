import { describe, expect, test } from 'vitest';
import {
  type ActorResolution,
  folderSyncActor,
  resolveActor,
  SYSTEM_ACTOR,
  type WriterActor,
} from './resolve-actor.ts';

const chat = {
  'openknowledge-connection-type': 'desktop_acp_mcp',
  'openknowledge-session-id': 'thread-7f3a',
  'openknowledge-session-name': 'Claude Code',
};

type Client =
  | { readonly id: string; readonly via?: 'cloud_mcp'; readonly firstParty?: true }
  | undefined;

function resolution(client: Client, headers: Readonly<Record<string, string>>): ActorResolution {
  return resolveActor({ principalId: 'person-1', client, headers });
}

function actor(client: Client, headers: Readonly<Record<string, string>>): WriterActor {
  const resolved = resolution(client, headers);
  if (resolved.kind !== 'actor') throw new Error(`expected an actor, got: ${resolved.detail}`);
  return resolved.actor;
}

const typed = (type: string) => ({ 'openknowledge-connection-type': type });

describe('resolveActor: the types our apps send', () => {
  test('our desktop app keeps the type it sends, and the session as sent', () => {
    expect(actor({ id: 'ok-desktop' }, chat)).toEqual({
      principalId: 'person-1',
      clientId: 'ok-desktop',
      connectionType: 'desktop_acp_mcp',
      sessionId: 'thread-7f3a',
      sessionName: 'Claude Code',
    });
  });

  test('every type our apps may send is kept', () => {
    for (const type of [
      'cli',
      'local_mcp',
      'desktop_acp_cli',
      'desktop_acp_mcp',
      'desktop_terminal_cli',
      'desktop_terminal_mcp',
      'desktop',
      'folder_sync',
    ])
      expect(actor({ id: 'ok-cli' }, typed(type)).connectionType).toBe(type);
  });

  test('the local server has no OAuth client and keeps the type it is sent', () => {
    expect(actor(undefined, chat)).toEqual({
      principalId: 'person-1',
      clientId: null,
      connectionType: 'desktop_acp_mcp',
      sessionId: 'thread-7f3a',
      sessionName: 'Claude Code',
    });
  });

  test('a browser page on the local server has no client and keeps browser', () => {
    expect(actor(undefined, typed('browser')).connectionType).toBe('browser');
  });

  test('our app, or the local server, with no type records none', () => {
    for (const client of [{ id: 'ok-cli' }, { id: 'ok-desktop' }, undefined])
      expect(actor(client, {}).connectionType).toBeNull();
  });

  test('an app ID Cloud marks as ours, such as a nightly Desktop build, is ours', () => {
    expect(actor({ id: 'ok-desktop-nightly', firstParty: true }, chat).connectionType).toBe(
      'desktop_acp_mcp',
    );
    expect(
      actor({ id: 'ok-desktop-nightly', via: 'cloud_mcp', firstParty: true }, chat).connectionType,
    ).toBe('desktop_acp_mcp');
    expect(actor({ id: 'ok-desktop-nightly', via: 'cloud_mcp' }, chat).connectionType).toBe(
      'cloud_mcp',
    );
  });

  test('our app on the Cloud MCP is not recorded as another app', () => {
    expect(actor({ id: 'ok-desktop', via: 'cloud_mcp' }, {}).connectionType).toBeNull();
    expect(actor({ id: 'ok-desktop', via: 'cloud_mcp' }, chat).connectionType).toBe(
      'desktop_acp_mcp',
    );
  });

  test('an unknown or server-only type from our app is refused', () => {
    for (const type of ['cloud_mcp', 'system', 'browser', 'made-up', ''])
      expect(resolution({ id: 'ok-desktop' }, typed(type)).kind).toBe('refused');
  });
});

describe('resolveActor: the web app', () => {
  test('a browser session keeps browser or desktop, with no client ID', () => {
    expect(actor({ id: 'ok-cloud-web' }, typed('browser'))).toEqual({
      principalId: 'person-1',
      clientId: null,
      connectionType: 'browser',
      sessionId: null,
      sessionName: null,
    });
    expect(actor({ id: 'ok-cloud-web' }, typed('desktop')).connectionType).toBe('desktop');
  });

  test('a browser session with no type records none', () => {
    expect(actor({ id: 'ok-cloud-web' }, {}).connectionType).toBeNull();
  });

  test('a browser session with a type that is not a screen is refused', () => {
    for (const headers of [typed('cli'), typed('folder_sync'), typed('made-up')])
      expect(resolution({ id: 'ok-cloud-web' }, headers).kind).toBe('refused');
  });
});

describe('resolveActor: registered apps that are not ours', () => {
  test('on the Cloud MCP they are cloud_mcp, whatever type they send', () => {
    expect(actor({ id: 'claude-ai', via: 'cloud_mcp' }, chat)).toEqual({
      principalId: 'person-1',
      clientId: 'claude-ai',
      connectionType: 'cloud_mcp',
      sessionId: 'thread-7f3a',
      sessionName: 'Claude Code',
    });
    for (const headers of [{}, typed('made-up')])
      expect(actor({ id: 'claude-ai', via: 'cloud_mcp' }, headers).connectionType).toBe(
        'cloud_mcp',
      );
  });

  test('anywhere but the Cloud MCP they are taken at the type they send, as best effort', () => {
    expect(actor({ id: 'claude-ai' }, typed('cli'))).toMatchObject({
      clientId: 'claude-ai',
      connectionType: 'cli',
    });
    expect(actor({ id: 'claude-ai' }, {}).connectionType).toBeNull();
    for (const headers of [typed('cloud_mcp'), typed('made-up')])
      expect(resolution({ id: 'claude-ai' }, headers)).toMatchObject({
        kind: 'refused',
        reason: 'connection_type',
      });
  });
});

describe('resolveActor: session values', () => {
  test('a session id outside the header contract is not stored', () => {
    for (const id of ['', 'a'.repeat(65), 'has space', 'semi;colon'])
      expect(
        actor(undefined, { ...typed('cli'), 'openknowledge-session-id': id }).sessionId,
      ).toBeNull();
  });

  test('the session name is trimmed and stripped of angle brackets', () => {
    expect(
      actor(undefined, { ...typed('cli'), 'openknowledge-session-name': '  <Codex>  ' })
        .sessionName,
    ).toBe('Codex');
  });
});

describe('server-set actors', () => {
  test('folder sync keeps the person and client and names the binding as its session', () => {
    expect(folderSyncActor(actor({ id: 'ok-desktop' }, chat), 'binding-1')).toEqual({
      principalId: 'person-1',
      clientId: 'ok-desktop',
      connectionType: 'folder_sync',
      sessionId: 'binding-1',
      sessionName: null,
    });
  });

  test('the system writer is the service principal with no client', () => {
    expect(SYSTEM_ACTOR).toEqual({
      principalId: 'openknowledge-service',
      clientId: null,
      connectionType: 'system',
      sessionId: null,
      sessionName: null,
    });
  });
});
