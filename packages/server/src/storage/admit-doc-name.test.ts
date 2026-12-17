import { describe, expect, test } from 'vitest';
import { createAdmitPath } from './admit-doc-name.ts';

describe('admitPath', () => {
  test('refuses an unsafe name before consulting the reserved gate', () => {
    const admit = createAdmitPath({
      isSafePath: () => false,
    });
    expect(admit('../escape')).toEqual({ ok: false, reason: 'invalid-name' });
  });

  test('admits an ordinary path unchanged', () => {
    const admit = createAdmitPath({
      isSafePath: () => true,
    });
    expect(admit('notes/plan.md')).toEqual({ ok: true, documentPath: 'notes/plan.md' });
  });

  test('refuses the system doc name', () => {
    const admit = createAdmitPath({
      isSafePath: () => true,
    });
    expect(admit('__system__')).toEqual({ ok: false, reason: 'reserved-name' });
  });

  test('admits a managed-artifact name — a readable content doc, not a reserved one', () => {
    const admit = createAdmitPath({
      isSafePath: () => true,
    });
    expect(admit('__skill__/acme/writing')).toEqual({
      ok: true,
      documentPath: '__skill__/acme/writing',
    });
  });
});
