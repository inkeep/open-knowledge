import { expect, test, vi } from 'vitest';
import { ConnectionKeyLedger, MAX_KEYS_PER_CONNECTION } from './connection-keys.ts';

test('a ledger answers the session and presence keys each connection minted, separately', () => {
  const ledger = new ConnectionKeyLedger();
  ledger.record('conn-a', { session: 'agent-api-caller-1', presence: 'agent-api-caller-1' });
  ledger.record('conn-a', { session: 'agent-api-caller-2' });
  ledger.record('conn-b', { presence: 'agent-api-caller-3' });
  expect(ledger.keysFor('conn-a')).toMatchObject({
    sessions: ['agent-api-caller-1', 'agent-api-caller-2'],
    presence: ['agent-api-caller-1'],
    droppedKeys: 0,
  });
  expect(ledger.keysFor('conn-b')).toMatchObject({
    sessions: [],
    presence: ['agent-api-caller-3'],
    droppedKeys: 0,
  });
  expect(ledger.keysFor('conn-c')).toBeUndefined();
});

test('a ledger records nothing for a connection that minted no key', () => {
  const ledger = new ConnectionKeyLedger();
  ledger.record('conn-a', {});
  expect(ledger.keysFor('conn-a')).toBeUndefined();
});

test('a full ledger drops the unpinned connection that recorded least recently and reports it', () => {
  const onConnectionsEvicted = vi.fn();
  const onKeysDropped = vi.fn();
  const ledger = new ConnectionKeyLedger({
    maxRecordedConnections: 2,
    onConnectionsEvicted,
    onKeysDropped,
  });
  ledger.record('conn-a', { session: 'a' });
  ledger.record('conn-b', { session: 'b' });
  ledger.record('conn-a', { session: 'a' });
  ledger.record('conn-c', { session: 'c' });
  expect(ledger.keysFor('conn-b')).toBeUndefined();
  expect(ledger.wasEvicted('conn-b')).toBe(true);
  expect(ledger.wasEvicted('conn-a')).toBe(false);
  expect(ledger.keysFor('conn-a')?.sessions).toEqual(['a']);
  expect(ledger.keysFor('conn-c')?.sessions).toEqual(['c']);
  expect(onConnectionsEvicted).toHaveBeenCalledWith(1);
  expect(onKeysDropped).not.toHaveBeenCalled();
});

test('a full ledger never drops a pinned connection', () => {
  const ledger = new ConnectionKeyLedger({ maxRecordedConnections: 2 });
  ledger.pin('conn-live');
  ledger.record('conn-live', { session: 'live' });
  for (const id of ['conn-1', 'conn-2', 'conn-3']) ledger.record(id, { session: id });
  expect(ledger.keysFor('conn-live')?.sessions).toEqual(['live']);
  expect(ledger.keysFor('conn-1')).toBeUndefined();
  expect(ledger.keysFor('conn-2')).toBeUndefined();
  expect(ledger.keysFor('conn-3')?.sessions).toEqual(['conn-3']);
});

test('a connection keeps only its most recent keys once it passes the per-connection bound, and says how many it dropped', () => {
  const onConnectionsEvicted = vi.fn();
  const onKeysDropped = vi.fn();
  const ledger = new ConnectionKeyLedger({ onConnectionsEvicted, onKeysDropped });
  const minted = Array.from({ length: MAX_KEYS_PER_CONNECTION + 1 }, (_, i) => `session-${i}`);
  for (const session of minted) ledger.record('conn-a', { session });
  expect(ledger.keysFor('conn-a')).toMatchObject({ sessions: minted.slice(1), droppedKeys: 1 });
  expect(onKeysDropped).toHaveBeenCalledWith(1);
  expect(onConnectionsEvicted).not.toHaveBeenCalled();
});

test('unpinning a connection forgets only the keys its cleanup acted on', () => {
  const ledger = new ConnectionKeyLedger();
  ledger.pin('conn-a');
  ledger.record('conn-a', { session: 'first', presence: 'first' });
  const acted = ledger.keysFor('conn-a');
  if (acted === undefined) throw new Error('expected recorded keys');
  ledger.record('conn-a', { session: 'later' });
  ledger.unpin('conn-a', acted);
  expect(ledger.keysFor('conn-a')).toMatchObject({
    sessions: ['later'],
    presence: [],
    droppedKeys: 0,
  });
  ledger.unpin('conn-a', ledger.keysFor('conn-a'));
  expect(ledger.keysFor('conn-a')).toBeUndefined();
});

test('unpinning keeps a key its connection recorded again after the cleanup read it', () => {
  const ledger = new ConnectionKeyLedger();
  ledger.pin('conn-a');
  ledger.record('conn-a', { session: 'same', presence: 'same' });
  const acted = ledger.keysFor('conn-a');
  ledger.record('conn-a', { session: 'same', presence: 'same' });
  ledger.unpin('conn-a', acted);
  expect(ledger.keysFor('conn-a')).toMatchObject({ sessions: ['same'], presence: ['same'] });
});

test('a ledger tells its observers each presence key a connection records', () => {
  const ledger = new ConnectionKeyLedger();
  const observed: Array<[string, string]> = [];
  const stop = ledger.observePresence((connectionId, key) => observed.push([connectionId, key]));
  ledger.record('conn-a', { session: 'session-only' });
  ledger.record('conn-a', { session: 'agent-1', presence: 'agent-1' });
  stop();
  ledger.record('conn-b', { presence: 'agent-2' });
  expect(observed).toEqual([['conn-a', 'agent-1']]);
});
