import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ShellSignedOutAlert } from '@/cloud-web/ShellSignedOutNotice';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  installCloudUploadUnloadHandlers,
} from '@/editor/image-upload/cloud-upload-queue';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  registerBrainSessionRecovery,
  reportBrainAccountChanged,
  reportBrainSessionEnded,
} from './brain-session-ended';
import { startPageSessionAfresh } from './page-session.test-helper';

beforeEach(() => {
  startPageSessionAfresh();
  onTestFinished(registerBrainSessionRecovery({ save: async () => {}, resume: () => {} }));
});

async function holdThePageWithAWaitingUpload(): Promise<void> {
  const { queue } = installOfflineCloudUploadQueue();
  onTestFinished(() => {
    queue.stopAll();
    __resetCloudUploadQueueForTests();
  });
  onTestFinished(installCloudUploadUnloadHandlers());
  queue.enqueue(new File([assetBytes('png')], 'diagram.png', { type: 'image/png' }), {
    parentDocName: 'docs/note.md',
  });
  await expect.poll(() => queue.hasPending()).toBe(true);
}

const BROWSERS = [
  { asks: 'inside the navigation call, as Chromium and Firefox do', later: false },
  { asks: 'after the navigation call returns, as Safari does', later: true },
] as const;

function personStaysWhenLeavingIsQuestioned(later: boolean): {
  readonly asked: () => number;
  readonly questioned: () => number;
} {
  let asked = 0;
  let questioned = 0;
  const ask = () => {
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    asked += 1;
    if (unload.defaultPrevented) questioned += 1;
  };
  const leave = (event: NavigateEvent) => {
    if (event.destination.sameDocument) return;
    if (later) setTimeout(ask, 0);
    else ask();
  };
  navigation.addEventListener('navigate', leave);
  onTestFinished(() => navigation.removeEventListener('navigate', leave));
  return { asked: () => asked, questioned: () => questioned };
}

function holdRecoverySave(): () => void {
  const saving = Promise.withResolvers<void>();
  let pending = false;
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        pending = true;
        return saving.promise;
      },
      resume: () => {},
    }),
  );
  onTestFinished(async () => {
    if (!pending) return;
    await act(async () => {
      saving.reject(new Error('Held recovery save interrupted by test teardown'));
    });
  });
  return () => {
    pending = false;
    saving.resolve();
  };
}

async function holdNextFrame(): Promise<() => Promise<void>> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let frameRan = false;
  requestAnimationFrame(() => {
    frameRan = true;
  });
  return async () => {
    expect(frameRan).toBe(false);
    await act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(frameRan).toBe(true);
  };
}

describe.each(BROWSERS)('when the browser asks about leaving $asks', ({ later }) => {
  beforeEach(holdThePageWithAWaitingUpload);

  test('Reload after an account change, when the person stays for an upload still waiting to send, shows the account change again, and Reload works again', async () => {
    const navigations = recordDocumentNavigations();
    const stay = personStaysWhenLeavingIsQuestioned(later);
    renderWithI18n(<BrainAccountRecoveryDialog />);
    act(() => reportBrainAccountChanged());

    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));

    await waitFor(() => expect(stay.questioned()).toBe(1));
    expect(navigations.all.map((entry) => entry.type)).toEqual(['reload']);
    const dialog = await screen.findByRole('dialog', { name: 'Your account changed' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(stay.questioned()).toBe(2));
    expect(navigations.all.map((entry) => entry.type)).toEqual(['reload', 'reload']);
  });

  test('Sign in again from the signed-out notice, when the person stays for an upload still waiting to send, leaves the notice usable', async () => {
    const navigations = recordDocumentNavigations();
    const stay = personStaysWhenLeavingIsQuestioned(later);
    renderWithI18n(
      <>
        <ShellSignedOutAlert />
        <BrainAccountRecoveryDialog />
      </>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    await waitFor(() => expect(stay.questioned()).toBe(1));
    expect(navigations.all.map((entry) => entry.type)).toEqual(['push']);
    await waitFor(() => expect(screen.queryByTestId('project-saving-blocker')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(stay.questioned()).toBe(2));
    expect(navigations.all.map((entry) => entry.type)).toEqual(['push', 'push']);
  });

  test('a session that ended, when the person stays for an upload still waiting to send, says they are signed out and their edits are saved, with Sign in again', async () => {
    const navigations = recordDocumentNavigations();
    const stay = personStaysWhenLeavingIsQuestioned(later);
    renderWithI18n(<BrainAccountRecoveryDialog />);

    act(() => reportBrainSessionEnded('/workspace/project'));

    await waitFor(() => expect(stay.questioned()).toBe(1));
    expect(new URL(navigations.urls()[0] ?? '').pathname).toBe('/login');
    const dialog = await screen.findByRole('dialog', {
      name: "You're signed out",
      description: 'Your edits are saved on this device.',
    });
    const signIn = within(dialog).getByRole('button', { name: 'Sign in again' });
    await waitFor(() => expect(document.activeElement).toBe(signIn));
    const releaseSave = holdRecoverySave();
    const releaseFrame = await holdNextFrame();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('dialog', { name: 'Saving your edits' });
    expect(stay.asked()).toBe(1);
    releaseSave();

    await waitFor(() => expect(stay.questioned()).toBe(2));
    expect(navigations.all.map((entry) => entry.type)).toEqual(['push', 'push']);
    const returnedDialog = await screen.findByRole('dialog', { name: "You're signed out" });
    const returnedSignIn = within(returnedDialog).getByRole('button', { name: 'Sign in again' });
    await releaseFrame();
    await waitFor(() => expect(document.activeElement).toBe(returnedSignIn));
    expect(stay.asked()).toBe(2);
  });
});

describe.each(BROWSERS)(
  'when nothing holds the page and the browser asks about leaving $asks',
  ({ later }) => {
    test('Reload after an account change stays on Finishing up while the page leaves', async () => {
      onTestFinished(installCloudUploadUnloadHandlers());
      const navigations = recordDocumentNavigations();
      const leaving = personStaysWhenLeavingIsQuestioned(later);
      renderWithI18n(<BrainAccountRecoveryDialog />);
      act(() => reportBrainAccountChanged());

      await userEvent.click(screen.getByRole('button', { name: 'Reload' }));

      await waitFor(() => expect(leaving.asked()).toBe(1));
      expect(leaving.questioned()).toBe(0);
      expect(navigations.all.map((entry) => entry.type)).toEqual(['reload']);
      await act(async () => {});
      expect(screen.queryByRole('dialog', { name: 'Finishing up' })).not.toBeNull();
    });
  },
);

test('Reload after an account change, when the save takes a moment and the person stays, puts focus back on Reload', async () => {
  await holdThePageWithAWaitingUpload();
  const releaseSave = holdRecoverySave();
  recordDocumentNavigations();
  const stay = personStaysWhenLeavingIsQuestioned(false);
  renderWithI18n(<BrainAccountRecoveryDialog />);
  act(() => reportBrainAccountChanged());

  const initialReload = screen.getByRole('button', { name: 'Reload' });
  await waitFor(() => expect(document.activeElement).toBe(initialReload));
  const releaseFrame = await holdNextFrame();
  await userEvent.keyboard('{Enter}');
  await screen.findByRole('dialog', { name: 'Saving your edits' });
  expect(stay.asked()).toBe(0);
  releaseSave();

  await waitFor(() => expect(stay.questioned()).toBe(1));
  const dialog = await screen.findByRole('dialog', { name: 'Your account changed' });
  const reload = within(dialog).getByRole('button', { name: 'Reload' });
  await releaseFrame();
  await waitFor(() => expect(document.activeElement).toBe(reload));
  expect(stay.asked()).toBe(1);
});
