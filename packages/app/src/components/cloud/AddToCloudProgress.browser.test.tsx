import { cleanup } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AddToCloudProgress } from './AddToCloudProgress';

afterEach(async () => {
  cleanup();
  await dynamicActivate('en');
});

function renderRefusal(maximum: number) {
  const status: CloudConvertStatus = {
    attemptId: 'sample-attempt',
    stage: 'failed',
    progress: null,
    problem: 'plan-limit',
    planLimit: { limit: 'brainCount', maximum, billing: { access: 'none' } },
    message: null,
    projectUrl: null,
    canStop: false,
    canResume: false,
    waiting: [],
  };
  return renderWithI18n(<AddToCloudProgress status={status} showFolderStage={false} />);
}

function renderUnfinishedSetup(
  canResume: boolean,
  problem: CloudConvertStatus['problem'] = 'unexpected',
) {
  const status: CloudConvertStatus = {
    attemptId: 'sample-attempt',
    stage: 'needs-attention',
    progress: null,
    problem,
    planLimit: null,
    message: null,
    projectUrl: 'https://cloud.example/brains/sample',
    canStop: false,
    canResume,
    waiting: [],
  };
  return renderWithI18n(<AddToCloudProgress status={status} showFolderStage />);
}

function renderFailure(
  problem: CloudConvertStatus['problem'],
  planLimit: CloudConvertStatus['planLimit'],
) {
  const status: CloudConvertStatus = {
    attemptId: 'sample-attempt',
    stage: 'failed',
    progress: null,
    problem,
    planLimit,
    message: null,
    projectUrl: null,
    canStop: false,
    canResume: false,
    waiting: [],
  };
  return renderWithI18n(<AddToCloudProgress status={status} showFolderStage={false} />);
}

const BRAIN_CLOSED = 'Nobody can open the cloud brain until setup finishes.';

test.each([
  [
    'journal-unreadable',
    'OpenKnowledge no pudo leer el historial de traslados a la nube en este equipo. Contacta con soporte antes de volver a intentarlo.',
  ],
  [
    'create-unconfirmed',
    'No se pudo confirmar el cambio. Revisa los detalles del cerebro antes de volver a intentarlo.',
  ],
] as const)(
  '%s shows localized guidance without the desktop diagnostic',
  async (problem, guidance) => {
    await dynamicActivate('es');
    const status: CloudConvertStatus = {
      attemptId: 'sample-attempt',
      stage: 'failed',
      progress: null,
      problem,
      planLimit: null,
      message: 'Diagnostic from desktop',
      projectUrl: null,
      canStop: false,
      canResume: false,
      waiting: [],
    };
    const view = renderWithI18n(<AddToCloudProgress status={status} showFolderStage={false} />);
    expect(view.getByTestId('add-to-cloud-problem').textContent).toBe(guidance);
    expect(view.queryByTestId('add-to-cloud-problem-detail')).toBeNull();
  },
);

test('Add to Cloud reports a one-brain creation limit in English', async () => {
  await dynamicActivate('en');
  const view = renderRefusal(1);
  expect(view.getByTestId('add-to-cloud-problem').textContent).toMatch(/\b1 brain\b/);
});

test('Add to Cloud displays the creation limit in the active language’s digits', async () => {
  await dynamicActivate('bn');
  const view = renderRefusal(3);
  expect(view.getByTestId('add-to-cloud-problem').textContent).toContain('৩');
});

test('setup that cannot be resumed says nobody can open the cloud brain yet', async () => {
  const view = renderUnfinishedSetup(false);
  expect(view.queryByText(BRAIN_CLOSED)).not.toBeNull();
});

test('setup that can be resumed does not claim the cloud brain is closed, because its window is already open', async () => {
  const view = renderUnfinishedSetup(true);
  expect(view.getByTestId('add-to-cloud-needs-attention')).not.toBeNull();
  expect(view.queryByText(BRAIN_CLOSED)).toBeNull();
});

test('a moved brain whose folder sync could not start says so and where to start it later, never to delete the cloud brain', async () => {
  const view = renderUnfinishedSetup(true, 'folder-sync-not-started');
  const panel = view.getByTestId('add-to-cloud-needs-attention');
  expect(view.getByTestId('add-to-cloud-problem').textContent).toBe(
    "The cloud brain is ready, but folder sync couldn't start. Try again.",
  );
  expect(panel.textContent).toContain(
    "If you close this, you can start folder sync later in the cloud brain's Folder sync settings.",
  );
  expect(panel.textContent).not.toMatch(/delete the cloud brain/i);
  expect(view.queryByText(BRAIN_CLOSED)).toBeNull();
});

test('an import refused for the document storage limit names that limit and its size, and links someone who manages billing to Billing', async () => {
  const view = renderFailure('plan-limit', {
    limit: 'documentStorage',
    maximum: 5_000_000_000,
    billing: { access: 'manage', url: 'https://cloud.example/~/workspaces/ws-1/settings/billing' },
  });
  expect(view.getByTestId('add-to-cloud-problem').textContent).toBe(
    "Moving this brain's pages would take the workspace past its document storage limit of 5 GB. To make room, delete content in this workspace or upgrade the plan in the workspace's Billing settings.",
  );
  expect(view.getByTestId('add-to-cloud-billing-link').getAttribute('href')).toBe(
    'https://cloud.example/~/workspaces/ws-1/settings/billing',
  );
});

test('an import refused for the asset storage limit names that limit and asks a workspace owner to upgrade when the person cannot manage billing', async () => {
  const view = renderFailure('plan-limit', {
    limit: 'assetStorage',
    maximum: 10_000_000_000,
    billing: { access: 'none' },
  });
  expect(view.getByTestId('add-to-cloud-problem').textContent).toBe(
    "Moving this brain's attachments would take the workspace past its asset storage limit of 10 GB. To make room, delete content in this workspace or ask a workspace owner to upgrade the plan.",
  );
  expect(view.getByTestId('add-to-cloud-failed')).not.toBeNull();
  expect(view.queryByTestId('add-to-cloud-billing-link')).toBeNull();
});

test('an import with more attachments than one cloud brain can hold says to remove some attachments', async () => {
  const view = renderFailure('brain-attachment-limit', null);
  expect(view.getByTestId('add-to-cloud-problem').textContent).toBe(
    "This brain's attachments are more than one cloud brain can hold. Remove some attachments, then try again.",
  );
});
