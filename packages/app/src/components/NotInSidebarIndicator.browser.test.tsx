import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { useSetting } from '@/settings/root/use-setting';
import { subscribeToFilesSectionReveal } from './files-section-reveal-store';

const { NotInSidebarIndicator } = await import('./NotInSidebarIndicator');

function HiddenFilesReadAnswered() {
  const choice = useSetting('files.showHidden');
  return choice.answeredEntry === undefined ? null : <p>hidden files read</p>;
}

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

beforeEach(() => {
  const brainId = parseDeviceBrainId(LOCAL_BRAIN);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4100',
  });
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe('NotInSidebarIndicator', () => {
  test.each([
    'notes/todo',
    '.openknowledge/skills/writer/SKILL',
    '__skill__/global/writer',
    '__template__/.private/meeting-notes',
  ])('%s does not need a Hidden files remedy', async (documentPath) => {
    const { Wrapper } = filesSettingsFixture();
    render(
      <I18nProvider i18n={i18n}>
        <Wrapper>
          <HiddenFilesReadAnswered />
          <NotInSidebarIndicator entry={{ kind: 'document', documentPath }} />
        </Wrapper>
      </I18nProvider>,
    );

    expect(await screen.findByText('hidden files read')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show hidden files' })).toBeNull();
  });

  test('showing hidden files from the marker changes the setting and removes the marker', async () => {
    const { reader, Wrapper } = filesSettingsFixture();
    render(
      <I18nProvider i18n={i18n}>
        <Wrapper>
          <NotInSidebarIndicator entry={{ kind: 'document', documentPath: '.scratch/note' }} />
        </Wrapper>
      </I18nProvider>,
    );

    const flip = await screen.findByRole('button', { name: 'Show hidden files' });
    await vi.waitFor(() => expect(flip).toBeEnabled());
    await userEvent.click(flip);

    await vi.waitFor(async () =>
      expect((await reader.read()).settings['files.showHidden']?.value).toBe(true),
    );
    expect(screen.queryByTestId('not-in-sidebar-indicator')).toBeNull();
  });

  test('the marker waits for the hidden-files setting to be read', async () => {
    const { endpoint, reader, Wrapper } = filesSettingsFixture();
    const stored = await reader.read();
    const held = Promise.withResolvers<void>();
    endpoint.answerLocal('device.brains.settings.get', async () => {
      await held.promise;
      return stored;
    });
    onTestFinished(() => held.resolve());
    render(
      <I18nProvider i18n={i18n}>
        <Wrapper>
          <p>page</p>
          <NotInSidebarIndicator entry={{ kind: 'document', documentPath: '.scratch/note' }} />
        </Wrapper>
      </I18nProvider>,
    );

    expect(await screen.findByText('page')).toBeVisible();
    expect(screen.queryByTestId('not-in-sidebar-indicator')).toBeNull();
    held.resolve();
    expect(await screen.findByTestId('not-in-sidebar-indicator')).toBeVisible();
  });

  test('a hidden-files choice that cannot be changed draws no marker', async () => {
    const { endpoint, Wrapper } = filesSettingsFixture();
    endpoint.answerLocal('device.brains.settings.get', () =>
      Response.json({
        settings: {
          'files.showHidden': {
            value: false,
            source: 'unusable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
            problem: { file: '/test/settings.yml', line: 3, column: 5, message: 'files' },
          },
        },
      }),
    );
    render(
      <I18nProvider i18n={i18n}>
        <Wrapper>
          <HiddenFilesReadAnswered />
          <NotInSidebarIndicator entry={{ kind: 'document', documentPath: '.scratch/note' }} />
        </Wrapper>
      </I18nProvider>,
    );

    expect(await screen.findByText('hidden files read')).toBeVisible();
    expect(screen.queryByTestId('not-in-sidebar-indicator')).toBeNull();
  });
});

test('a refused change after the marker disappears offers Open to reveal Files', async () => {
  const { endpoint, Wrapper } = filesSettingsFixture();
  const held = Promise.withResolvers<Response>();
  endpoint.answerLocal('device.brains.settings.update', () => held.promise);
  onTestFinished(() => {
    held.resolve(Response.error());
  });
  const reveal = vi.fn();
  onTestFinished(subscribeToFilesSectionReveal(reveal));
  render(
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <NotInSidebarIndicator entry={{ kind: 'document', documentPath: '.scratch/note' }} />
      </Wrapper>
      <BaseToaster />
    </I18nProvider>,
  );
  const flip = await screen.findByRole('button', { name: 'Show hidden files' });
  await vi.waitFor(() => expect(flip).toBeEnabled());
  await userEvent.click(flip);
  await vi.waitFor(() => expect(screen.queryByTestId('not-in-sidebar-indicator')).toBeNull());
  held.resolve(
    Response.json(
      {
        code: 'SETTINGS_UNREADABLE',
        message: 'Settings file cannot be read.',
      },
      { status: 409 },
    ),
  );
  expect(await screen.findByText('Not saved')).toBeVisible();
  expect(screen.getByText('Hidden files in Files')).toBeVisible();
  await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
  expect(reveal).toHaveBeenCalledOnce();
});
