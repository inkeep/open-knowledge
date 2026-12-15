import { act, screen } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  registerBrainSessionRecovery,
  reportBrainSessionEnded,
  reportBrainSessionRestored,
} from './brain-session-ended';
import { toast } from './toast';

test('locks immediately, retries failed local saves, and navigates once to log-in, coming back to the document', async () => {
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/workspace/project/#my-document');
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  const navigations = recordDocumentNavigations();
  let complete!: () => void;
  const save = vi
    .fn()
    .mockRejectedValueOnce(new Error('Disk full'))
    .mockImplementation(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      complete = resolve;
      return promise;
    });
  const resume = vi.fn();
  const unregister = registerBrainSessionRecovery({ save, resume });
  const view = renderWithI18n(
    <>
      <BaseToaster />
      <BrainAccountRecoveryDialog />
    </>,
  );
  try {
    const control = await act(async () => toast.show({ title: 'Save refused', tone: 'error' }));
    expect(shownNotices().map((notice) => notice.title)).toEqual(['Save refused']);
    act(() => toast.clear(control));
    await act(async () => reportBrainSessionEnded('/workspace/project'));
    expect(screen.getByRole('dialog', { name: "Couldn't save your edits" }).textContent).toContain(
      'Your edits could not be saved',
    );
    expect(shownNotices()).toEqual([]);
    expect(navigations.all).toEqual([]);
    act(() => reportBrainSessionEnded('/workspace/project'));
    act(() => reportBrainSessionRestored());
    expect(save).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('dialog').textContent).toContain('Saving your edits');
    expect(screen.queryByRole('button')).toBeNull();
    expect(navigations.all).toEqual([]);
    await act(async () => complete());
    expect(navigations.all.map((entry) => entry.type)).toEqual(['push']);
    const destination = new URL(navigations.urls()[0] ?? '');
    expect(destination.origin + destination.pathname).toBe(`${location.origin}/login`);
    expect([...destination.searchParams]).toEqual([['next', '/workspace/project/#my-document']]);
    expect(screen.getByRole('dialog').textContent).toContain('Finishing up');
    act(() => reportBrainSessionRestored());
    expect(resume).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    unregister();
  }
});
