import { bugReportConsent } from '@inkeep/openknowledge-core/bug-report-consent';
import { act } from '@testing-library/react';
import { createContext, type ReactNode, use, useState } from 'react';
import { assert, expect, onTestFinished, test } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { installCloudBugReportSendToasts } from '@/components/CloudBugReportSendToast';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { HeaderBanner } from '@/components/HeaderBanner';
import { outOfStorageCopy, toastUploadFailure } from '@/editor/image-upload/upload-refusal-copy';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { type CloudBugReportResult, prepareCloudBugReport } from '@/lib/cloud-bug-report';
import { createCloudBugReportSendManager } from '@/lib/cloud-bug-report-send';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';
import { toast } from '@/lib/toast';
import {
  type LiveRegionEvent,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Button } from './base-button';
import { BaseToaster } from './base-toast';

const tray = page.getByRole('region', { name: 'Notifications', exact: true });
const polite = { role: 'region', name: 'Notifications', live: 'polite' };

function Host({ children }: { children?: ReactNode }) {
  return (
    <>
      {children}
      <BaseToaster />
    </>
  );
}

async function liveText() {
  const session = cdp();
  const { frameTree } = await session.send('Page.getFrameTree');
  const frames = [frameTree];
  let frameId: string | undefined;
  while (frames.length > 0) {
    const tree = frames.pop();
    if (tree === undefined) break;
    if (tree.frame.url === location.href) frameId = tree.frame.id;
    frames.push(...(tree.childFrames ?? []));
  }
  if (frameId === undefined) throw new Error('The browser test frame is missing from Chromium');
  const { nodes } = await session.send('Accessibility.getFullAXTree', { frameId });
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  type Region = { role: unknown; name: unknown; live: string };
  const texts: (Region & { text: unknown })[] = [];
  function visit(node: (typeof nodes)[number], region?: Region) {
    const live = node.properties?.find((property) => property.name === 'live')?.value.value;
    const source =
      !node.ignored && (live === 'polite' || live === 'assertive')
        ? { role: node.role?.value, name: node.name?.value, live }
        : region;
    if (source && !node.ignored && node.role?.value === 'StaticText') {
      texts.push({ ...source, text: node.name?.value });
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child === undefined) throw new Error(`The accessibility tree is missing child ${id}`);
      visit(child, source);
    }
  }
  const root = nodes.find((node) => node.role?.value === 'RootWebArea');
  if (root === undefined)
    throw new Error('Chromium did not return the test frame accessibility tree');
  visit(root);
  return texts;
}

function regionWrites(events: readonly LiveRegionEvent[]) {
  return events
    .filter((event) => event.kind === 'write')
    .map((event) => ({
      role: event.element.getAttribute('role'),
      name: event.element.getAttribute('aria-label'),
      ...event.state,
    }));
}

function arrivals(events: readonly LiveRegionEvent[], phrase: string): Element[] {
  const counts = new Map<Element, number>();
  const sources: Element[] = [];
  for (const event of events) {
    if (event.kind !== 'write') continue;
    const count = event.state.text.split(phrase).length - 1;
    const before = counts.get(event.element) ?? 0;
    counts.set(event.element, count);
    if (event.state.exposed && !event.state.busy) {
      for (let i = before; i < count; i++) sources.push(event.element);
    }
  }
  return sources;
}

async function expectPolitePublication(events: () => readonly LiveRegionEvent[], words: string[]) {
  const observed = await liveText();
  console.info('Base UI live accessibility text (ordered)', observed);
  console.info('Live region writes (ordered)', regionWrites(events()));
  expect(observed).toEqual(words.map((text) => ({ ...polite, text })));
  const region = tray.element();
  for (const phrase of words) {
    expect(arrivals(events(), phrase), phrase).toEqual([region]);
  }
}

test('the ordinary startup warning publishes its title and rename lines once to the named polite region', async () => {
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  const unsubscribe = installOnboardingToastListener({ bridge: window.okDesktop });
  if (unsubscribe === undefined) throw new Error('The onboarding listener did not attach');
  onTestFinished(unsubscribe);
  onTestFinished(() => toast.clearAll());
  const events = recordLiveRegions();
  bridge.sendOnboardingToast(startupWarning);
  renderWithI18n(<Host />, { reactStrictMode: true });

  const title =
    'OpenKnowledge no longer reads these environment variables. Set the new names instead.';
  const lines = [
    'OK_RECLAIM_DISABLE → OPENKNOWLEDGE_RECLAIM_DISABLE',
    'OK_UPDATER_FEED_URL → OPENKNOWLEDGE_UPDATER_FEED_URL',
  ];
  const card = tray.getByRole('dialog', { name: title });
  await expect.element(card).toHaveAccessibleDescription(lines.join(' '));
  expect(card.element().closest('[data-slot="toast-viewport"]')).toBe(tray.element());
  console.info('Browser', (await cdp().send('Browser.getVersion')).product);
  await expectPolitePublication(events, [title, ...lines]);
});

const Brain = createContext('Missing page context');

function BrainName() {
  return use(Brain);
}

test('the populated page-owned banner publishes the portaled title, detail and action once', async () => {
  const view = renderWithI18n(<Host />, { reactStrictMode: true });
  await expect.element(tray).toHaveAttribute('aria-live', 'polite');
  const events = recordLiveRegions();
  view.rerender(
    <Host>
      <Brain value="Atlas">
        <HeaderBanner
          severity="info"
          detail={<p>Waiting for the server to reconnect.</p>}
          actions={
            <Button size="sm" variant="outline">
              Check connection
            </Button>
          }
        >
          <BrainName />
        </HeaderBanner>
      </Brain>
    </Host>,
  );

  const card = tray.getByRole('dialog', { name: 'Atlas' });
  const detail = 'Waiting for the server to reconnect.';
  await expect.element(card).toHaveAccessibleDescription(detail);
  await expect.element(card.getByRole('button', { name: 'Check connection' })).toBeVisible();
  expect(card.element().closest('[data-slot="toast-viewport"]')).toBe(tray.element());
  await expectPolitePublication(events, ['Atlas', detail, 'Check connection']);
});

test('the workspace storage refusal publishes its message and See storage action once', async () => {
  const previousScope = getBrainScope();
  const url = location.href;
  const projectPath = '/projects/12345678-1234-4234-8234-123456789012/';
  onTestFinished(() => {
    act(() => switchBrainScope(previousScope));
    setControlPlaneLinks(null);
    history.replaceState(history.state, '', url);
  });
  history.replaceState(history.state, '', projectPath);
  setControlPlaneLinks({
    workspaceId: '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d',
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });

  renderWithI18n(<Host />);
  await expect.element(tray).toHaveAttribute('aria-live', 'polite');
  const events = recordLiveRegions();
  act(() => toastUploadFailure(outOfStorageCopy('assetStorage')));

  const title = 'This workspace is out of storage';
  const description =
    "New assets can't be uploaded until there's room for them. Delete assets you no longer need, or upgrade the workspace plan.";
  const card = tray.getByRole('dialog', { name: title });
  await expect.element(card).toHaveAccessibleDescription(description);
  const action = card.getByRole('link', { name: 'See storage' });
  await expect.element(action).toHaveAccessibleDescription('Opens in a new tab');
  expect(card.element().closest('[data-slot="toast-viewport"]')).toBe(tray.element());
  await expectPolitePublication(events, [title, description, 'See storage']);
});

const failure = "Couldn't remove Ada. Try again.";

function FailedConfirmation() {
  const [error, setError] = useState<string | null>(null);
  return (
    <ConfirmationDialog
      open
      onOpenChange={() => undefined}
      title="Remove Ada from Acme?"
      description="They lose access to Acme and its projects."
      action="Remove member"
      destructive
      failure={error}
      onConfirm={() => setError(failure)}
    />
  );
}

test('the confirmation failure reaches only the dialog alert while its Base companion remains visible', async () => {
  renderWithI18n(
    <Host>
      <FailedConfirmation />
    </Host>,
  );
  const dialog = page.getByRole('alertdialog', { name: 'Remove Ada from Acme?' });
  await expect.element(dialog).toBeVisible();
  await expect.element(tray).toHaveAttribute('aria-live', 'polite');
  const events = recordLiveRegions();
  await dialog.getByRole('button', { name: 'Remove member' }).click();

  const alert = dialog.getByRole('alert');
  await expect.element(alert).toHaveTextContent(failure);
  const companion = tray.getByRole('dialog', { name: 'There was a problem' });
  await expect.element(companion.getByText(failure)).toBeVisible();
  expect(companion.element().closest('[data-slot="toast-viewport"]')).toBe(tray.element());
  const exposed = await liveText();
  console.info('Base UI live accessibility text (ordered)', exposed);
  console.info('Live region writes (ordered)', regionWrites(events()));
  expect(exposed).toEqual([{ role: 'alert', name: '', live: 'assertive', text: failure }]);
  expect(companion.element()).toHaveAttribute('aria-live', 'off');
  expect(arrivals(events(), failure).filter((source) => source !== tray.element())).toEqual([
    alert.element(),
  ]);
});

test('a tucked notice publishes both its batched arrival and its later report failure once', async () => {
  await commands.parkPointerOutsideViewport();
  const reply = Promise.withResolvers<CloudBugReportResult>();
  const manager = createCloudBugReportSendManager({
    prepare: (draft) => prepareCloudBugReport(draft, null, Date.now()),
    send: () => reply.promise,
    subscribeSessionEnd: () => {},
  });
  onTestFinished(installCloudBugReportSendToasts(manager));
  onTestFinished(() => reply.resolve({ status: 'busy' }));
  onTestFinished(() => toast.clearAll());
  renderWithI18n(<Host />);
  await expect.element(tray).toHaveAttribute('aria-live', 'polite');
  const events = recordLiveRegions();
  const newer = ['Map saved', 'Notes synced', 'Changes uploaded'];
  act(() => {
    manager.start({
      note: 'Synthetic report',
      consent: bugReportConsent([], {}),
      screenshot: null,
      images: [],
      recording: null,
      email: null,
      document: null,
      detailedDiagnostics: null,
    });
    for (const title of newer) toast.show({ title, lifetime: { kind: 'until-closed' } });
  });

  const sending = 'Sending report';
  const heading = tray.getByText(sending, { exact: true }).element();
  const card = heading.closest('[data-slot="notice-card"]');
  assert(card);
  expect(card).toHaveAttribute('data-tucked');
  const batch = await liveText();
  for (const text of [...newer, sending]) {
    expect.soft(batch.filter((entry) => entry.text === text)).toEqual([{ ...polite, text }]);
    expect(arrivals(events(), text)).toEqual([tray.element()]);
  }

  const failure = "Couldn't send the report";
  await act(async () => reply.resolve({ status: 'busy' }));
  await expect.element(tray.getByText(failure, { exact: true })).toBeInTheDocument();
  expect(card).toHaveAttribute('data-tucked');
  expect((await liveText()).filter((entry) => entry.text === failure)).toEqual([
    { ...polite, text: failure },
  ]);
  expect(arrivals(events(), failure)).toEqual([tray.element()]);
  const retry = card.querySelector<HTMLButtonElement>(
    '[data-slot="notice-actions"] button:last-child',
  );
  assert(retry);
  expect(retry).toHaveTextContent('Try again');
  retry.focus();
  expect(document.activeElement).not.toBe(retry);
  await tray.getByText(newer[0], { exact: true }).hover();
  await expect
    .element(tray.getByRole('button', { name: 'Collapse notifications' }))
    .toBeInTheDocument();
  expect(card).not.toHaveAttribute('data-tucked');
  retry.focus();
  expect(document.activeElement).toBe(retry);
  expect(arrivals(events(), failure)).toEqual([tray.element()]);
});
