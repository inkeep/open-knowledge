import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { i18n } from '@/lib/i18n';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { SharedWithYou } from './SharedWithYou';
import type { SharedFile } from './shared-files';

const TWENTY_MINUTES = 20 * 60_000;
const ONE_MINUTE = 60_000;

afterEach(() => {
  vi.useRealTimers();
});

function IdleClockReading() {
  return <output>{useActivityClock()}</output>;
}

test('a card first rendered after the shared clock sat idle shows the age at render time', () => {
  const { locale, locales } = i18n;
  onTestFinished(() => i18n.activate(locale, locales));
  i18n.activate('en');
  const renderedAt = Date.now() + TWENTY_MINUTES;
  vi.useFakeTimers({ now: renderedAt, toFake: ['Date'] });

  const idleClock = Number(
    renderToStaticMarkup(<IdleClockReading />).replace(/^<output>|<\/output>$/g, ''),
  );
  expect(renderedAt - idleClock).toBeGreaterThanOrEqual(TWENTY_MINUTES);

  const file: SharedFile = {
    id: '00000000-0000-4000-8000-000000000001',
    brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
    title: 'Release notes',
    sharedBy: {
      userId: 'user-sharer',
      name: 'Test Owner',
      image: null,
      email: 'sharer@example.test',
    },
    grantVersion: 'grant_1',
    sharedAt: new Date(renderedAt - ONE_MINUTE).toISOString(),
    createdAt: new Date(renderedAt - ONE_MINUTE).toISOString(),
    workspace: { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' },
    url: 'https://example.com/review-crew/handbook/~/guides/release-notes',
  };

  const text = renderedMessageText(<SharedWithYou files={[file]} />);

  expect(text).toContain('Release notes');
  expect(text).toContain('Shared by Test Owner 1 minute ago');
});
