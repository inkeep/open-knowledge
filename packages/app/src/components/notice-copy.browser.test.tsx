import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { Textarea } from '@/components/ui/textarea';
import { WorkspaceStorageBanner } from '@/components/WorkspaceStorageBanner';
import { clearRecoveryFailure, reportRecoveryFailure } from '@/editor/recovery-failure';
import { dynamicActivate } from '@/lib/activate-locale';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { createQueryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { toast, toastId } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SyncStatusIndicator } from './SyncStatusDot';
import { BaseToaster } from './ui/base-toast';

const tray = page.getByRole('region', { name: 'Notifications', exact: true });

afterEach(() => toast.clearAll());

async function refuseNextCopy() {
  const session = cdp();
  const { targetInfo } = await session.send('Target.getTargetInfo');
  const browserContextId = targetInfo.browserContextId;
  onTestFinished(async () => {
    await session.send('Browser.resetPermissions', { browserContextId });
  });
  await session.send('Browser.setPermission', {
    browserContextId,
    origin: location.origin,
    permission: { name: 'clipboard-write' },
    setting: 'denied',
  });
  const intercept = new AbortController();
  onTestFinished(() => intercept.abort());
  window.addEventListener(
    'copy',
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { capture: true, once: true, signal: intercept.signal },
  );
  return async () => {
    intercept.abort();
    await session.send('Browser.resetPermissions', { browserContextId });
  };
}

test('copies the same issue from its toast and from its card under the sync dot', async ({
  onTestFinished,
}) => {
  const title = "Can't save to this brain";
  const message = `${title}\nYou no longer have edit access. Your unsaved text is kept on this device.`;
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator
        brain="cloud"
        issues={[{ kind: 'no-edit-access', documentPaths: ['draft'] }]}
      />
    </>,
  );
  const notice = tray.getByRole('dialog', { name: title });
  const copy = notice.getByRole('button', { name: 'Copy message' });
  await expect.element(notice).toBeVisible();
  expect(copy.elements()).toHaveLength(1);
  const media = cdp();
  onTestFinished(async () => {
    await media.send('Emulation.setEmulatedMedia', { features: [] });
  });
  await media.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'forced-colors', value: 'active' }],
  });
  expect(matchMedia('(forced-colors: active)').matches).toBe(true);
  const copyControl = copy.element();
  const restingOutline = getComputedStyle(copyControl).outlineStyle;
  await commands.writeSystemClipboard('Earlier selection');
  await userEvent.keyboard('{F6}');
  await expect.element(tray).toHaveFocus();
  await userEvent.tab();
  await expect.element(notice).toHaveFocus();
  await userEvent.tab();
  await expect.element(copy).toHaveFocus();
  expect(copyControl.matches(':focus-visible')).toBe(true);
  const focusedStyle = getComputedStyle(copyControl);
  expect(focusedStyle.outlineStyle).not.toBe(restingOutline);
  expect(Number.parseFloat(focusedStyle.outlineWidth)).toBeGreaterThan(0);
  expect(focusedStyle.outlineColor).not.toBe('rgba(0, 0, 0, 0)');
  expect(focusedStyle.outlineColor).not.toBe(getComputedStyle(notice.element()).backgroundColor);
  await media.send('Emulation.setEmulatedMedia', { features: [] });
  await userEvent.keyboard('{Enter}');
  await expect.element(notice.getByRole('status')).toHaveTextContent('Copied');
  expect((await commands.readSystemClipboard()).text).toBe(message);
  await notice.getByRole('button', { name: 'Show' }).click();
  const card = page.getByRole('region', { name: title, exact: true });
  await commands.writeSystemClipboard('A different selection');
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  expect(matchMedia('(hover: none)').matches).toBe(true);
  const touchCopy = card.getByRole('button', { name: 'Copy message' });
  await expect.element(touchCopy).toBeVisible();
  const popover = touchCopy.element().closest('[data-slot="popover-content"]');
  if (!(popover instanceof HTMLElement)) throw new Error('The card is not in the status popover');
  await Promise.all(
    popover.getAnimations({ subtree: true }).map((animation) => animation.finished),
  );
  const element = touchCopy.element();
  const box = element.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  expect(element.contains(document.elementFromPoint(x, y))).toBe(true);
  const frame = window.frameElement?.getBoundingClientRect();
  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: x + (frame?.left ?? 0), y: y + (frame?.top ?? 0) }],
  });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.element(card.getByRole('status')).toHaveTextContent('Copied');
  expect((await commands.readSystemClipboard()).text).toBe(message);
  expect(tray.getByRole('dialog').elements()).toHaveLength(1);
});

test.for([
  { kind: 'error', tone: 'error', offered: true },
  { kind: 'warning', tone: 'warning', offered: true },
  { kind: 'success', tone: 'success', offered: false },
  { kind: 'information', tone: 'info', offered: false },
  { kind: 'plain', tone: 'default', offered: false },
] as const)('$kind notices offer Copy message: $offered', async ({ tone, offered }) => {
  renderWithI18n(<BaseToaster />);
  toast.show({ title: 'Field notes moved', tone, lifetime: { kind: 'until-closed' } });
  const notice = tray.getByRole('dialog', { name: 'Field notes moved' });
  await expect.element(notice.getByRole('button', { name: 'Close toast' })).toBeVisible();
  expect(notice.getByRole('button', { name: 'Copy message' }).elements()).toHaveLength(
    offered ? 1 : 0,
  );
});

test('the Copy message tooltip paints above its own notice card', async () => {
  renderWithI18n(<BaseToaster />);
  toast.show({
    title: "Couldn't save the report",
    tone: 'error',
    lifetime: { kind: 'until-closed' },
  });
  const notice = tray.getByRole('dialog', { name: "Couldn't save the report" });
  await notice.getByRole('button', { name: 'Copy message' }).hover();
  const tooltip = page.getByRole('tooltip');
  await expect.element(tooltip).toHaveTextContent('Copy message');
  const popup = tooltip.element();
  await Promise.all(popup.getAnimations({ subtree: true }).map((animation) => animation.finished));
  const card = notice.element().getBoundingClientRect();
  const tip = popup.getBoundingClientRect();
  const overlap = {
    top: Math.max(card.top, tip.top),
    bottom: Math.min(card.bottom, tip.bottom),
    left: Math.max(card.left, tip.left),
    right: Math.min(card.right, tip.right),
  };
  expect(overlap.bottom).toBeGreaterThan(overlap.top);
  expect(overlap.right).toBeGreaterThan(overlap.left);
  const hit = document.elementFromPoint(
    (overlap.left + overlap.right) / 2,
    (overlap.top + overlap.bottom) / 2,
  );
  expect(popup.contains(hit)).toBe(true);
});

test('a refused copy selects the current localized issue and its list for native copy and paste', async ({
  onTestFinished,
}) => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const title = 'Cambios aún sin guardar';
  const message = [
    title,
    'Pendiente de guardarse en el cerebro:',
    'notes/Budget',
    'notes/Forecast',
    '',
    'Se guardan en este dispositivo. Volver a intentarlo suele solucionarlo.',
  ].join('\n');
  const fixture = (pages: string[]) => (
    <>
      <Textarea aria-label="Draft" />
      <BaseToaster />
      <SyncStatusIndicator brain="cloud" issues={[{ kind: 'stuck', pages }]} />
    </>
  );
  const view = renderWithI18n(fixture(['Old page']));
  const notice = page.getByRole('dialog', { name: title, exact: true });
  await expect.element(notice.getByText('Old page')).toBeVisible();
  const original = notice.element();
  view.rerender(fixture(['notes/Budget', 'notes/Forecast']));
  await expect.element(notice.getByText('notes/Forecast')).toBeVisible();
  expect(notice.element()).toBe(original);
  const copy = notice.getByRole('button', { name: 'Copiar el mensaje' });
  await commands.writeSystemClipboard('Earlier selection');
  await copy.click();
  await expect.element(notice.getByRole('status')).toHaveTextContent('Copiado');
  expect((await commands.readSystemClipboard()).text).toBe(message);

  await commands.writeSystemClipboard('Before manual copy');
  const restoreCopy = await refuseNextCopy();
  await copy.click();
  await expect.element(copy).toHaveAttribute('data-copy-state', 'failed');
  await restoreCopy();
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  const draft = page.getByRole('textbox', { name: 'Draft' });
  await draft.click();
  await userEvent.keyboard('{ControlOrMeta>}v{/ControlOrMeta}');
  await expect.element(draft).toHaveValue(message);
  expect(notice.element()).toBe(original);
});

test('a copy refusal arriving after a replacement leaves the new title alone', async ({
  onTestFinished,
}) => {
  const scope = getBrainScopeSignal();
  reportRecoveryFailure('Draft', scope);
  onTestFinished(() => clearRecoveryFailure('Draft', scope));
  const fixture = (detail: string | null) => (
    <>
      <BaseToaster />
      <SyncStatusIndicator
        brain="cloud"
        issues={[
          {
            kind: 'create-failed',
            documentPath: 'Draft',
            keptIn: 'window',
            attempt: 'refused',
            detail,
          },
        ]}
      />
    </>
  );
  const view = renderWithI18n(fixture('First refusal'));
  const notice = tray.getByRole('dialog', { name: "Couldn't create Draft" });
  const copy = notice.getByRole('button', { name: 'Copy message' });
  await expect.element(notice.getByText('First refusal')).toBeVisible();
  const held = Promise.withResolvers<void>();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockReturnValueOnce(held.promise);
  const fallback = vi.spyOn(document, 'execCommand').mockReturnValueOnce(false);
  onTestFinished(() => {
    write.mockRestore();
    fallback.mockRestore();
  });
  await copy.click();
  expect(write).toHaveBeenCalledWith("Couldn't create Draft\nFirst refusal");
  view.rerender(fixture(null));
  await expect.element(notice.getByText('First refusal')).not.toBeInTheDocument();
  await act(async () =>
    held.reject(new DOMException('Write permission denied', 'NotAllowedError')),
  );
  expect(notice.getByRole('status').element().textContent).toBe('');
  expect(String(document.getSelection())).toBe('');
  await copy.click();
  await expect.element(notice.getByRole('status')).toHaveTextContent('Copied');
  expect((await commands.readSystemClipboard()).text).toBe("Couldn't create Draft");
});

test('a copy refusal arriving after the error turns into progress leaves the reader selection alone', async ({
  onTestFinished,
}) => {
  const id = toastId('report-send-late-refusal');
  const lifetime = { kind: 'until-closed' } as const;
  renderWithI18n(
    <>
      <p>Reader notes</p>
      <BaseToaster />
    </>,
  );
  toast.show({ id, title: "Couldn't send the report", tone: 'error', lifetime });
  const failed = tray.getByRole('dialog', { name: "Couldn't send the report" });
  const copy = failed.getByRole('button', { name: 'Copy message' });
  await expect.element(copy).toBeVisible();
  const card = failed.element();
  const held = Promise.withResolvers<void>();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockReturnValueOnce(held.promise);
  const fallback = vi.spyOn(document, 'execCommand').mockReturnValueOnce(false);
  onTestFinished(() => {
    write.mockRestore();
    fallback.mockRestore();
  });
  await copy.click();
  expect(write).toHaveBeenCalledWith("Couldn't send the report");
  toast.show({ id, title: 'Sending report', tone: 'info', lifetime });
  const sending = tray.getByRole('dialog', { name: 'Sending report' });
  await expect.element(sending).toBeVisible();
  expect(sending.element()).toBe(card);
  expect(sending.getByRole('button', { name: 'Copy message' }).elements()).toHaveLength(0);
  document.getSelection()?.selectAllChildren(page.getByText('Reader notes').element());
  await act(async () =>
    held.reject(new DOMException('Write permission denied', 'NotAllowedError')),
  );
  expect(fallback).toHaveBeenCalledWith('copy');
  expect(String(document.getSelection())).toBe('Reader notes');
});

test('a refused copy does not reappear as a failure when the notice turns back into an error', async () => {
  const id = toastId('report-send-retry');
  const failedReport = {
    id,
    title: "Couldn't send the report",
    tone: 'error',
    lifetime: { kind: 'until-closed' },
  } as const;
  renderWithI18n(<BaseToaster />);
  toast.show(failedReport);
  const notice = tray.getByRole('dialog', { name: "Couldn't send the report" });
  const copy = notice.getByRole('button', { name: 'Copy message' });
  await expect.element(copy).toBeVisible();
  const card = notice.element();
  const restoreCopy = await refuseNextCopy();
  await copy.click();
  await expect.element(copy).toHaveAttribute('data-copy-state', 'failed');
  const failureNotes = notice.getByText(/Couldn't copy\./);
  await expect.poll(() => failureNotes.elements().length).toBeGreaterThan(0);
  await restoreCopy();
  document.getSelection()?.removeAllRanges();
  toast.show({ id, title: 'Sending report', tone: 'info', lifetime: { kind: 'until-closed' } });
  const sending = tray.getByRole('dialog', { name: 'Sending report' });
  await expect.element(sending).toBeVisible();
  expect(sending.element()).toBe(card);
  toast.show(failedReport);
  await expect.element(copy).toBeVisible();
  expect(notice.element()).toBe(card);
  expect(copy.element().hasAttribute('data-copy-state')).toBe(false);
  expect(failureNotes.elements()).toHaveLength(0);
});

test('copy and manual paste use the refreshed storage reading and leave See storage available', async () => {
  const workspaceId = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
  const mark = markPageAsCloudWeb();
  onTestFinished(() => mark.remove());
  const api = installSettingsApi({
    workspaces: [{ workspaceId, name: 'Acme', alias: 'acme', usageLimits: { assetStorage: 10e9 } }],
    privateBrains: [
      {
        brainId: '6f1d8c2b-4e3a-4b7d-9a5c-1e0f2d3b4c6a',
        workspaceId,
        storedBytes: { files: 12e9 },
      },
    ],
  });
  onTestFinished(() => api.uninstall());
  bindPageAccount(SETTINGS_API_ACCOUNT.id);
  onTestFinished(resetPageAccountForTests);
  setControlPlaneLinks({ workspaceId, signOutUrl: '/auth/sign-out', loginUrl: '/login' });
  onTestFinished(() => setControlPlaneLinks(null));
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  const view = renderWithI18n(
    <QueryClientProvider client={client}>
      <Textarea aria-label="Draft" />
      <BaseToaster />
      <WorkspaceStorageBanner />
    </QueryClientProvider>,
  );
  onTestFinished(view.unmount);
  const banner = tray.getByTestId('workspace-storage-banner');
  const title = banner.getByRole('heading');
  const storage = banner.getByRole('link', { name: 'See storage' });
  await expect
    .element(title)
    .toHaveTextContent('This workspace is over its storage plan: 12 GB of 10 GB of assets.');
  const original = banner.element();
  const link = storage.element();
  api.setUsageLimits(workspaceId, { assetStorage: 8e9 });
  await client.invalidateQueries({
    queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).workspaceUsage(workspaceId),
  });
  const current = 'This workspace is over its storage plan: 12 GB of 8 GB of assets.';
  await expect.element(title).toHaveTextContent(current);
  expect(banner.element()).toBe(original);
  expect(storage.element()).toBe(link);
  const copy = banner.getByRole('button', { name: 'Copy message' });
  expect(copy.elements()).toHaveLength(1);
  await commands.writeSystemClipboard('Earlier selection');
  await copy.click();
  await expect.element(banner.getByRole('status')).toHaveTextContent('Copied');
  expect((await commands.readSystemClipboard()).text).toBe(current);
  await commands.writeSystemClipboard('Before manual copy');
  const restoreCopy = await refuseNextCopy();
  await copy.click();
  await expect.element(copy).toHaveAttribute('data-copy-state', 'failed');
  await restoreCopy();
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  const draft = page.getByRole('textbox', { name: 'Draft' });
  await draft.click();
  await userEvent.keyboard('{ControlOrMeta>}v{/ControlOrMeta}');
  await expect.element(draft).toHaveValue(current);
  expect(banner.element()).toBe(original);
  await expect.element(storage).toBeVisible();
  expect(storage.element()).toBe(link);
});
