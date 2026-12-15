import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  acquireBrainNavigationPresentation,
  navigateAfterBrainSave,
  registerBrainSessionRecovery,
  reportBrainAccountChanged,
  reportBrainSessionEnded,
  reportBrainSessionRestored,
} from '@/lib/brain-session-ended';
import type { Clients } from '@/lib/data/clients/clients';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccountRecoveryDialog } from './BrainAccountRecoveryDialog';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  toast.clearAll();
});

test('blocks navigation on a failed save, supports retry, and blocks editing until navigation', async () => {
  const navigate = vi.fn();
  const resume = vi.fn();
  let complete!: () => void;
  const save = vi
    .fn()
    .mockRejectedValueOnce(new Error('Disk full'))
    .mockImplementation(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      complete = resolve;
      return promise;
    });
  const unregister = registerBrainSessionRecovery({ save, resume });
  renderWithI18n(<BrainAccountRecoveryDialog />);
  act(() => reportBrainAccountChanged());
  expect(screen.getByRole('dialog').textContent).toContain('Your account changed');
  await act(async () => {
    expect(await navigateAfterBrainSave(navigate)).toBe(false);
  });
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Reload' }).hasAttribute('disabled')).toBe(false);
  vi.useFakeTimers();
  let timedOut!: Promise<boolean>;
  act(() => {
    timedOut = navigateAfterBrainSave(navigate);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(await timedOut).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Reload' }).hasAttribute('disabled')).toBe(false);
  vi.useRealTimers();
  act(() => reportBrainSessionRestored());
  expect(resume).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();

  let pending!: Promise<boolean>;
  act(() => {
    pending = navigateAfterBrainSave(navigate);
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByTestId('project-saving-blocker').getAttribute('aria-busy')).toBe('true');
  expect((await screen.findByRole('dialog')).textContent).toContain('Saving your edits');
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  expect(navigate).not.toHaveBeenCalled();
  expect(await navigateAfterBrainSave(navigate)).toBe(false);
  await act(async () => {
    complete();
    expect(await pending).toBe(true);
  });
  expect(navigate).toHaveBeenCalledOnce();
  const finishing = screen.getByRole('dialog').textContent;
  expect(finishing).toContain('Finishing up');
  expect(finishing).toContain('Your edits are saved on this device.');
  expect(finishing).not.toContain('Saving your edits');
  unregister();
});

test('a presentation claim hides the saving status until every claim ends', async () => {
  vi.useFakeTimers();
  const saved = Promise.withResolvers<void>();
  const unregister = registerBrainSessionRecovery({
    save: () => saved.promise,
    resume: vi.fn(),
  });
  renderWithI18n(<BrainAccountRecoveryDialog />);
  const first = acquireBrainNavigationPresentation();
  const second = acquireBrainNavigationPresentation();
  act(() => {
    void navigateAfterBrainSave(() => false);
  });
  expect(screen.queryByTestId('project-saving-blocker')).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  act(() => first());
  act(() => first());
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  act(() => second());
  expect(screen.getByRole('dialog').textContent).toContain('Saving your edits');
  await act(async () => {
    saved.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });
  unregister();
});

test('a presentation claim leaves the account-changed state visible', async () => {
  renderWithI18n(<BrainAccountRecoveryDialog />);
  const release = acquireBrainNavigationPresentation();
  act(() => reportBrainAccountChanged());
  expect(screen.getByRole('dialog').textContent).toContain('Your account changed');
  expect(screen.getByRole('button', { name: 'Reload' })).toBeDefined();
  release();
});

test('in a desktop window the saving and failed-save messages say window, matching the signed-out retry copy', async () => {
  vi.stubGlobal('okDesktop', {});
  const { installClients } = await import('@/lib/data/clients/installed-clients');
  installClients({ cloudServer: 'https://cloud.example' } as Clients);
  vi.useFakeTimers();
  const saved = Promise.withResolvers<void>();
  const unregister = registerBrainSessionRecovery({
    save: vi.fn().mockReturnValueOnce(saved.promise).mockRejectedValue(new Error('Disk full')),
    resume: vi.fn(),
  });
  renderWithI18n(
    <>
      <BaseToaster />
      <BrainAccountRecoveryDialog />
    </>,
  );
  let pending!: Promise<boolean>;
  act(() => {
    pending = navigateAfterBrainSave(() => false);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  const saving = screen.getByRole('dialog').textContent;
  expect(saving).toContain('Keep this window open while your edits are saved on this device.');
  expect(saving).not.toContain('tab');
  await act(async () => {
    saved.reject(new Error('Disk full'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(await pending).toBe(false);
  expect(shownNotices().map(({ title }) => title)).toEqual([
    'Your edits could not be saved on this device. Try again before closing this window, or your unsaved edits will be lost.',
  ]);
  await act(async () => {
    reportBrainSessionEnded('/workspace/project/login');
    await vi.advanceTimersByTimeAsync(0);
  });
  const failed = screen.getByRole('dialog', { name: "Couldn't save your edits" }).textContent;
  expect(failed).toContain(
    'Your edits could not be saved on this device. Try again before closing this window, or your unsaved edits will be lost.',
  );
  expect(failed).not.toContain('tab');
  unregister();
});
