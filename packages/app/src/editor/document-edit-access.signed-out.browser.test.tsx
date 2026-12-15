import { act } from '@testing-library/react';
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { endPageAccountSession } from '@/lib/page-account';
import { enter, resetEditAccessInputsAround, STATES } from './document-edit-access.test-helper';

vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  useResource: () => undefined,
}));

resetEditAccessInputsAround();

describe('after the account session ends, which lasts until a reload', () => {
  beforeAll(() => {
    act(() => {
      endPageAccountSession();
    });
  });

  test.each([
    { name: 'with nothing else', overlay: {} },
    { name: 'while the open check runs', overlay: { phase: 'checking' } },
    { name: 'while a Brain is set up', overlay: { pendingBrain: true } },
  ] as const)('a Cloud editor reads view-only $name', ({ overlay }) => {
    expect(enter({ ...STATES.editor, ...overlay })).toBe(
      'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=y',
    );
  });

  test('a Cloud answer not loaded yet reads view-only', () => {
    expect(enter(STATES.loading)).toBe(
      'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    );
  });
});
