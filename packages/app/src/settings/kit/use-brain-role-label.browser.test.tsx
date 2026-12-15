import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, test } from 'vitest';
import { useBrainRoleLabel } from './use-brain-role-label';

test('names no label for a brain role this version does not know', () => {
  const { result } = renderHook(() => useBrainRoleLabel(), {
    wrapper: ({ children }: { readonly children: ReactNode }) => (
      <I18nProvider i18n={i18n}>{children}</I18nProvider>
    ),
  });
  expect(['owner', 'viewer', 'commenter'].map(result.current)).toEqual(['Owner', 'Viewer', null]);
});
