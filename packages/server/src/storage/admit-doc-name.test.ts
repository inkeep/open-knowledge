import { describe, expect, test } from 'vitest';
import { createAdmitDocName } from './admit-doc-name.ts';

describe('admitDocName', () => {
  test('refuses an unsafe name before consulting the reserved gate', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => false,
    });
    expect(admit('../escape')).toEqual({ ok: false, reason: 'invalid-name' });
  });

  test('admits an ordinary path unchanged', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
    });
    expect(admit('notes/plan.md')).toEqual({ ok: true, docName: 'notes/plan.md' });
  });

  test('refuses the system doc name', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
    });
    expect(admit('__system__')).toEqual({ ok: false, reason: 'reserved-name' });
  });

  test('admits a managed-artifact name — a readable content doc, not a reserved one', () => {
    const admit = createAdmitDocName({
      isSafeDocName: () => true,
    });
    expect(admit('__skill__/acme/writing')).toEqual({
      ok: true,
      docName: '__skill__/acme/writing',
    });
  });
});
