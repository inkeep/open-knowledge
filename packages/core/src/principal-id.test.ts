import { describe, expect, test } from 'vitest';
import {
  carryLocalPrincipalId,
  isControlPlanePrincipalId,
  isLocalPrincipalId,
  isPrincipalId,
  isPrincipalWriterId,
  mintLocalPrincipalId,
} from './principal-id.ts';

describe('principal ids', () => {
  test('a control-plane id has the user prefix and twelve lowercase letters or digits', () => {
    expect(isControlPlanePrincipalId('usr_7km2xp9qa4ls')).toBe(true);
    for (const id of [
      '7Km2xP9Qa4Ls',
      'Mk8GCB6Cy0cyNENx5L2N9Zdg0kBd2iCZ',
      '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      'usr_7km2xp9qa4l',
      'usr_7km2xp9qa4lsx',
      'usr_7Km2xp9qa4ls',
      'USR_7km2xp9qa4ls',
      'agt_7km2xp9qa4ls',
      'svc_7km2xp9qa4ls',
      'usr_7km2xp9qa4-s',
      'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    ])
      expect(isControlPlanePrincipalId(id)).toBe(false);
  });

  test('a machine-local id is local- and a lowercase uuid', () => {
    expect(isLocalPrincipalId('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(true);
    expect(isLocalPrincipalId('local-3F2504E0-4F89-41D3-9A0C-0305E82C3301')).toBe(false);
    expect(isLocalPrincipalId('principal-3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(false);
    expect(isLocalPrincipalId('local-usr_7km2xp9qa4ls')).toBe(false);
  });

  test('a minted machine-local id is never a control-plane id', () => {
    const minted = mintLocalPrincipalId();
    expect(isLocalPrincipalId(minted)).toBe(true);
    expect(isControlPlanePrincipalId(minted)).toBe(false);
    expect(mintLocalPrincipalId()).not.toBe(minted);
  });
});

describe('principal writer ids', () => {
  test('history keeps classifying the retired principal- shape and its sentinels', () => {
    expect(isPrincipalWriterId('usr_7km2xp9qa4ls')).toBe(true);
    expect(isPrincipalWriterId('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(true);
    expect(isPrincipalWriterId('principal-3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(true);
    expect(isPrincipalWriterId('principal-anonymous')).toBe(true);
    expect(isPrincipalWriterId('principal-a/b')).toBe(false);
    expect(isPrincipalWriterId('agent-claude-code')).toBe(false);
  });

  test('only the current shapes are principal ids', () => {
    expect(isPrincipalId('usr_7km2xp9qa4ls')).toBe(true);
    expect(isPrincipalId('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(true);
    expect(isPrincipalId('principal-anonymous')).toBe(false);
  });
});

describe('carrying a stored local id', () => {
  test('a principal-<uuid> keeps its uuid as local-<uuid>', () => {
    expect(carryLocalPrincipalId('principal-3F2504E0-4F89-41D3-9A0C-0305E82C3301')).toBe(
      'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    );
    expect(carryLocalPrincipalId('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(
      'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    );
  });

  test('anything without a uuid to carry is refused', () => {
    expect(carryLocalPrincipalId('principal-tim')).toBeNull();
    expect(carryLocalPrincipalId('usr_7km2xp9qa4ls')).toBeNull();
    expect(carryLocalPrincipalId('')).toBeNull();
  });
});
