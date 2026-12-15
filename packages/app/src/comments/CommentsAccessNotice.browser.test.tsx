import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { Messages } from '@lingui/core';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentsAccessNotice } from './CommentsAccessNotice';

afterEach(() => {
  act(() => i18n.activate(FALLBACK_LOCALE));
});

test('the read-only notice follows a language change while it is open', () => {
  renderWithI18n(<CommentsAccessNotice why="workspace-read-only" />);
  expect(
    screen.getByText('This workspace is read-only until a workspace owner subscribes.'),
  ).toBeVisible();

  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  act(() => i18n.activate('es'));

  expect(
    screen.getByText(
      'Este espacio de trabajo está en solo lectura hasta que un propietario del espacio de trabajo se suscriba.',
    ),
  ).toBeVisible();
});
