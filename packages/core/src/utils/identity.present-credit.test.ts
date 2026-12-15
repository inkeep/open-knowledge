import { describe, expect, test } from 'vitest';
import { type User, type WriterCredit, WriterCreditSchema } from '../public-api/schemas.ts';
import { type AttributedWrite, presentCredit, type StoredCredit, writeGroupKey } from './identity';

const omar: User = { userId: 'usr_omar', name: 'Omar', image: null, email: 'omar@example.com' };
const people: Record<string, User> = { usr_omar: omar };
const personOf = (userId: string) => people[userId];
const clientNameOf = (clientId: string) => (clientId === 'client_chatgpt' ? 'ChatGPT' : undefined);

function write(fields: Partial<AttributedWrite>): StoredCredit {
  return {
    kind: 'attributed',
    write: {
      principalId: 'usr_omar',
      actorClientId: null,
      actorConnectionType: null,
      actorSessionName: null,
      ...fields,
    },
  };
}

const direct: WriterCredit = { createdBy: omar, actor: null };
const service: WriterCredit = { createdBy: null, actor: { name: 'OpenKnowledge' } };
const via = (name: string): WriterCredit => ({ createdBy: omar, actor: { name } });

describe('presentCredit', () => {
  test.for<{ case: string; stored: StoredCredit; expected: WriterCredit }>([
    {
      case: 'browser write is the person directly',
      stored: write({ actorConnectionType: 'browser' }),
      expected: direct,
    },
    {
      case: 'browser write stays the person directly even with a session name',
      stored: write({ actorConnectionType: 'browser', actorSessionName: 'OpenKnowledge' }),
      expected: direct,
    },
    {
      case: 'CLI typed by a person is the person directly',
      stored: write({ actorClientId: 'ok-cli', actorConnectionType: 'cli' }),
      expected: direct,
    },
    {
      case: 'CLI run by a harness names the harness',
      stored: write({
        actorClientId: 'ok-cli',
        actorConnectionType: 'cli',
        actorSessionName: 'claude-code',
      }),
      expected: via('Claude'),
    },
    {
      case: 'no type and no session name is the person directly',
      stored: write({ actorClientId: 'ok-cli' }),
      expected: direct,
    },
    {
      case: 'no type with a session name names the harness',
      stored: write({ actorClientId: 'ok-cli', actorSessionName: 'Codex' }),
      expected: via('Codex'),
    },
    {
      case: 'local MCP names the harness',
      stored: write({
        actorClientId: 'ok-cli',
        actorConnectionType: 'local_mcp',
        actorSessionName: 'Cursor',
      }),
      expected: via('Cursor'),
    },
    {
      case: 'Desktop chat over the CLI names the harness',
      stored: write({
        actorClientId: 'ok-desktop',
        actorConnectionType: 'desktop_acp_cli',
        actorSessionName: 'claude-code',
      }),
      expected: via('Claude'),
    },
    {
      case: 'Desktop chat over MCP names the harness',
      stored: write({
        actorClientId: 'ok-desktop',
        actorConnectionType: 'desktop_acp_mcp',
        actorSessionName: 'Codex',
      }),
      expected: via('Codex'),
    },
    {
      case: 'hosted MCP names the harness it sent',
      stored: write({
        actorClientId: 'client_chatgpt',
        actorConnectionType: 'cloud_mcp',
        actorSessionName: 'claude-code',
      }),
      expected: via('Claude'),
    },
    {
      case: 'hosted MCP with no session name falls back to the registered client name',
      stored: write({ actorClientId: 'client_chatgpt', actorConnectionType: 'cloud_mcp' }),
      expected: via('Codex'),
    },
    {
      case: 'hosted MCP with no session name and no known client is a generic agent',
      stored: write({ actorClientId: 'client_unregistered', actorConnectionType: 'cloud_mcp' }),
      expected: via('Agent'),
    },
    {
      case: 'a row stored as hosted_mcp before the rename is still the agent',
      stored: write({ actorClientId: 'client_chatgpt', actorConnectionType: 'hosted_mcp' }),
      expected: via('Codex'),
    },
    {
      case: 'folder sync is the person directly',
      stored: write({
        actorClientId: 'ok-desktop',
        actorConnectionType: 'folder_sync',
        actorSessionName: 'OpenKnowledge Desktop',
      }),
      expected: direct,
    },
    {
      case: 'the service principal with no type is OpenKnowledge',
      stored: write({ principalId: 'openknowledge-service' }),
      expected: service,
    },
    {
      case: 'the system type is OpenKnowledge whatever the principal',
      stored: write({ actorConnectionType: 'system' }),
      expected: service,
    },
    {
      case: 'the system writer is OpenKnowledge with no person',
      stored: write({ principalId: 'openknowledge-service', actorConnectionType: 'system' }),
      expected: service,
    },
    {
      case: 'a write whose person no longer resolves keeps the user ID',
      stored: write({ principalId: 'usr_gone' }),
      expected: {
        createdBy: { userId: 'usr_gone', name: '', image: null, email: '' },
        actor: null,
      },
    },
    {
      case: 'a row that recorded no writer is unknown',
      stored: { kind: 'unknown' },
      expected: { createdBy: null, actor: null },
    },
  ])('$case', ({ stored, expected }) => {
    const credit = presentCredit(stored, { personOf, clientNameOf });

    expect(credit).toEqual(expected);
    expect(WriterCreditSchema.parse(credit)).toEqual(expected);
  });

  test.for(['local_mcp', 'desktop_acp_cli', 'desktop_acp_mcp'])(
    '%s with no session name is an agent named by its client',
    (actorConnectionType) => {
      const named = write({ actorClientId: 'client_chatgpt', actorConnectionType });
      const unnamed = write({ actorClientId: 'ok-cli', actorConnectionType });

      expect(presentCredit(named, { personOf, clientNameOf })).toEqual(via('Codex'));
      expect(presentCredit(unnamed, { personOf, clientNameOf })).toEqual(via('Agent'));
    },
  );

  test.for([
    ['claude-code', 'Claude'],
    ['Claude Code', 'Claude'],
    ['Anthropic/ClaudeAI', 'Claude'],
    ['codex-mcp-client', 'Codex'],
    ['some-app', 'some-app'],
  ])('an agent that sends %s is shown as %s', ([actorSessionName, shown]) => {
    const stored = write({ actorConnectionType: 'cloud_mcp', actorSessionName });

    expect(presentCredit(stored, { personOf })).toEqual(via(shown));
  });

  test('without a client lookup, hosted MCP with no session name is a generic agent', () => {
    const stored = write({ actorClientId: 'client_chatgpt', actorConnectionType: 'cloud_mcp' });

    expect(presentCredit(stored, { personOf })).toEqual(via('Agent'));
  });
});

describe('writeGroupKey', () => {
  test('two apps shown under one name stay two writers', () => {
    const keyOf = (actorSessionName: string) =>
      writeGroupKey({
        principalId: 'usr_omar',
        actorClientId: null,
        actorConnectionType: 'cloud_mcp',
        actorSessionId: null,
        actorSessionName,
      });

    expect(keyOf('claude-code')).not.toBe(keyOf('Anthropic/ClaudeAI'));
  });
});
