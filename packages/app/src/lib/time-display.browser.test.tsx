import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { Messages } from '@lingui/core';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { BrainOpened } from '@/components/home/BrainOpened';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const FIVE_MINUTES_AGO = new Date(NOW - 5 * 60_000).toISOString();
const THREE_DAYS_AGO = new Date(NOW - 3 * 24 * 60 * 60_000).toISOString();

afterEach(() => {
  act(() => i18n.activate(FALLBACK_LOCALE));
});

test('a relative time follows the app language, not the browser default', () => {
  renderWithI18n(<BrainOpened at={FIVE_MINUTES_AGO} now={NOW} />);
  expect(screen.getByText(/5 minutes ago/)).toBeVisible();

  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  act(() => i18n.activate('es'));

  expect(screen.getByText(/hace 5 minutos/)).toBeVisible();
  expect(screen.queryByText(/5 minutes ago/)).toBeNull();
});

test('a time a few days old reads as days in the app language, not as minutes', () => {
  renderWithI18n(<BrainOpened at={THREE_DAYS_AGO} now={NOW} />);
  expect(screen.getByText(/3 days ago/)).toBeVisible();

  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  act(() => i18n.activate('es'));

  expect(screen.getByText(/hace 3 días/)).toBeVisible();
});
