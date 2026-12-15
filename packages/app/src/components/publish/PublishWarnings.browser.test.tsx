import type { Messages } from '@lingui/core';
import { act, screen, within } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import french from '@/locales/fr/messages.json';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PublishWarnings } from './PublishTab';
import type { BuildWarnings } from './publish-attempt-state';

const LINK_WARNING =
  'Some links are shown as plain text on the published page. Review the page before sharing.';
const WARNING_HEADING = 'Changes in the published page';
const LINK = { code: 'site_link_unavailable', detail: LINK_WARNING } as const;
const CLIP_REFUSED = {
  code: 'site_asset_download_refused',
  detail: 'clip.avi is not published, because a browser cannot show this type of file.',
} as const;

function renderLive(warnings: BuildWarnings) {
  return renderWithI18n(<PublishWarnings warnings={warnings} />);
}

function inFrench() {
  act(() => {
    i18n.load('fr', french.messages as unknown as Messages);
    i18n.activate('fr');
  });
  onTestFinished(() => i18n.activate('en'));
}

test('explains links converted to plain text without implying that publishing failed', () => {
  renderLive([LINK, LINK]);

  expect(screen.getByRole('heading', { name: WARNING_HEADING })).toBeVisible();
  const warnings = screen.getByTestId('publish-warnings');
  expect(within(warnings).getAllByRole('listitem')).toHaveLength(1);
  expect(warnings).toHaveTextContent(LINK_WARNING);
  expect(warnings).not.toHaveTextContent('site_link_unavailable');
});

test('shows the sentence of a warning the app does not explain itself', () => {
  renderLive([
    LINK,
    { code: 'site_diagram_unavailable', detail: 'A diagram could not be drawn.' },
    { code: 'site_warning_from_a_newer_build', detail: 'Something new happened.' },
  ]);

  const warnings = screen.getByTestId('publish-warnings');
  expect(
    within(warnings)
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual([LINK_WARNING, 'A diagram could not be drawn.', 'Something new happened.']);
});

test('tells the publisher that callouts with a custom color take their type color', () => {
  renderLive([{ code: 'site_callout_color_dropped', detail: 'Callout colors were dropped.' }]);

  expect(screen.getByTestId('publish-warnings')).toHaveTextContent(
    "Callouts with a custom color show their type's color on the published page.",
  );
});

test('names the withheld file in English', () => {
  renderLive([CLIP_REFUSED]);

  expect(screen.getByTestId('publish-warnings')).toHaveTextContent(CLIP_REFUSED.detail);
});

test('says a file was withheld without its name in another language', () => {
  inFrench();
  renderLive([CLIP_REFUSED]);

  const warnings = screen.getByTestId('publish-warnings');
  expect(warnings).toHaveTextContent(
    'Un fichier n’est pas publié, car un navigateur ne peut pas afficher son type.',
  );
  expect(warnings).not.toHaveTextContent('clip.avi');
});

test.each([
  { name: 'empty', warnings: [] },
  { name: 'unread', warnings: 'unread' },
] satisfies { name: string; warnings: BuildWarnings }[])(
  'omits the changes group when warnings are $name',
  ({ warnings }) => {
    const view = renderLive(warnings);

    expect(screen.queryByRole('heading', { name: WARNING_HEADING })).toBeNull();
    expect(screen.queryByTestId('publish-warnings')).toBeNull();
    expect(view.container).toBeEmptyDOMElement();
  },
);
