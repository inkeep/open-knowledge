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

function renderUnfinishedSetup(canResume: boolean) {
  const status: CloudConvertStatus = {
    attemptId: 'sample-attempt',
    stage: 'needs-attention',
    progress: null,
    problem: 'unexpected',
    planLimit: null,
    message: null,
    projectUrl: 'https://cloud.example/brains/sample',
    canStop: false,
    canResume,
    waiting: [],
  };
  return renderWithI18n(<AddToCloudProgress status={status} showFolderStage />);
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
