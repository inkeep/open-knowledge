import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';

vi.mock(import('react-dom/client'), async (load) => {
  const client = await load();
  return {
    ...client,
    createRoot(container, options) {
      const root = client.createRoot(container, options);
      onTestFinished(() => root.unmount());
      return root;
    },
  };
});

vi.mock('@/cloud-web/desktop-window/desktop-window-app', () => ({ DesktopWindowApp: () => null }));
vi.mock('@/components/desktop-root-app', () => ({
  DocumentHostRoot: () => null,
  preloadDocumentHostApp: () => {},
}));
vi.mock('@/components/acp/AcpHarnessAgentDetection', () => ({
  AcpHarnessAgentDetection: () => null,
}));
vi.mock('@/lib/acp/catalog', () => ({ useHydrateRegisteredAgentMeta: () => {} }));
vi.mock('@/lib/mcp-consent-store', () => ({ installMcpConsentListener: () => {} }));

test('desktop startup mounts the warning once and closes an ancestor notice independently', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => root.remove());
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { stateQuery: () => ({ channel: 'latest', schemaIncompatibility: null }) },
    otherMembers: {
      onServerRestarted: () => () => {},
      platform: 'darwin',
      spellcheck: {
        toggle: vi.fn(),
        onChanged: vi.fn(),
        onChangeProblem: () => () => {},
        languages: vi.fn(),
      },
    },
  });
  const onboarding = window.okDesktop?.onboarding;
  if (!onboarding) throw new Error('Desktop onboarding bridge is missing');
  const subscribe = onboarding.onToast;
  let beforeMount = false;
  vi.spyOn(onboarding, 'onToast').mockImplementation((listener) => {
    const unsubscribe = subscribe(listener);
    beforeMount = !root.hasChildNodes() && !document.querySelector('[data-slot="toast-viewport"]');
    bridge.sendOnboardingToast(startupWarning);
    return unsubscribe;
  });
  await import('./main');
  expect(beforeMount).toBe(true);
  const title =
    'OpenKnowledge no longer reads these environment variables. Set the new names instead.';
  const warning = page.getByRole('dialog', { name: title, exact: true });
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  expect(warning.elements()).toHaveLength(1);
  expect(page.getByRole('region', { name: /^Notifications\b/ }).elements()).toHaveLength(1);
  expect(warning.element().closest('[data-slot="toast-viewport"]')).not.toBeNull();
  bridge.sendOnboardingToast({ kind: 'ancestor-promote', ancestorPath: '/notes' });
  const ancestor = page.getByRole('dialog', {
    name: 'Opened existing OpenKnowledge brain at /notes',
  });
  await expect.element(ancestor).toBeVisible();
  expect(ancestor.element().closest('[data-slot="toast-viewport"]')).not.toBeNull();
  await ancestor.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(ancestor).not.toBeInTheDocument();
  expect(warning.element()).toBeVisible();
});
