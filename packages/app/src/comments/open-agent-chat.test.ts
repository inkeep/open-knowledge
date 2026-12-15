import { homeKey, PlaceRefSchema } from '@inkeep/openknowledge-core/names';
import { expect, onTestFinished, test } from 'vitest';
import { requestOpenAgentChat, subscribeToOpenAgentChatRequests } from './open-agent-chat';

const THIS_COMPUTER_HOME = homeKey({ host: 'device' });

test('a chat requested before the chat panel listens opens once it does', () => {
  requestOpenAgentChat('early', THIS_COMPUTER_HOME);
  const opened: string[] = [];
  const stop = subscribeToOpenAgentChatRequests((id) => opened.push(id), THIS_COMPUTER_HOME);
  requestOpenAgentChat('later', THIS_COMPUTER_HOME);
  stop();
  const again: string[] = [];
  const stopAgain = subscribeToOpenAgentChatRequests((id) => again.push(id), THIS_COMPUTER_HOME);
  stopAgain();
  expect(opened).toEqual(['early', 'later']);
  expect(again).toEqual([]);
});

test('a chat asked for on one Home opens on that Home, not on another Home still listening', () => {
  const workspaceHome = homeKey(
    PlaceRefSchema.parse({
      host: 'cloud',
      account: { server: 'https://cloud.example', accountId: 'acct-1' },
      workspaceId: 'ws-1',
    }),
  );
  const leaving: string[] = [];
  const stopLeaving = subscribeToOpenAgentChatRequests(
    (id) => leaving.push(id),
    THIS_COMPUTER_HOME,
  );
  requestOpenAgentChat('chat-1', workspaceHome);
  const arriving: string[] = [];
  const stopArriving = subscribeToOpenAgentChatRequests((id) => arriving.push(id), workspaceHome);
  stopLeaving();
  stopArriving();
  expect(leaving).toEqual([]);
  expect(arriving).toEqual(['chat-1']);
});

test('a chat asked for while two Homes listen opens only on the Home it was asked for', () => {
  const workspaceHome = homeKey(
    PlaceRefSchema.parse({
      host: 'cloud',
      account: { server: 'https://cloud.example', accountId: 'acct-1' },
      workspaceId: 'ws-1',
    }),
  );
  const onThisComputer: string[] = [];
  const onWorkspace: string[] = [];
  onTestFinished(
    subscribeToOpenAgentChatRequests((id) => onThisComputer.push(id), THIS_COMPUTER_HOME),
  );
  onTestFinished(subscribeToOpenAgentChatRequests((id) => onWorkspace.push(id), workspaceHome));
  requestOpenAgentChat('chat-1', workspaceHome);
  expect(onWorkspace).toEqual(['chat-1']);
  expect(onThisComputer).toEqual([]);
});
