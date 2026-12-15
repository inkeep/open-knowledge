import { describe, expect, test } from 'vitest';
import { createAdmitDocName } from './admit-doc-name.ts';

function neverResolve(): (raw: string) => string {
  return () => {
    throw new Error('resolveAlias should not run');
  };
}

describe('admitDocName', () => {
  test('refuses an unsafe name before consulting alias or the reserved gate', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => false,
      resolveAlias: neverResolve(),
    });
    expect(admit('../escape')).toEqual({ ok: false, reason: 'invalid-name' });
  });

  test('admits an ordinary name unchanged when no alias applies', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
      resolveAlias: (raw) => raw,
    });
    expect(admit('notes/plan')).toEqual({ ok: true, docName: 'notes/plan' });
  });

  test('resolves an alias to its canonical docName', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
      resolveAlias: (raw) => (raw === 'alias' ? 'canonical' : raw),
    });
    expect(admit('alias')).toEqual({ ok: true, docName: 'canonical' });
  });

  test('applies the reserved gate to the resolved name, not the raw one', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
      resolveAlias: () => '__system__',
    });
    expect(admit('looks-fine')).toEqual({ ok: false, reason: 'reserved-name' });
  });

  test('refuses the system doc name', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
      resolveAlias: (raw) => raw,
    });
    expect(admit('__system__')).toEqual({ ok: false, reason: 'reserved-name' });
  });

  test('admits a managed-artifact name — a readable content doc, not a reserved one', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
      resolveAlias: (raw) => raw,
    });
    expect(admit('__skill__/acme/writing')).toEqual({
      ok: true,
      docName: '__skill__/acme/writing',
    });
  });
});
