import type { CreateNewBannerKind } from '@inkeep/openknowledge-core';
import { withSpanSync } from '@inkeep/openknowledge-server';
import type { EntryPoint } from '../shared/entry-point.ts';
import type { NewBrainFlowKind } from './brain-opening/new-brain-folder.ts';

interface OnboardingTelemetryAttributes {
  flowKind: NewBrainFlowKind;
  entryPoint: EntryPoint;
  warningsCount: number;
  failedCount?: number;
}

const WARNINGS_COUNT_CAP = 8;
const FAILED_COUNT_CAP = 10;

export function recordCreateNewBannerShown(banner: CreateNewBannerKind): void {
  withSpanSync(
    'ok.desktop.createNewBannerShown',
    {
      attributes: {
        'ok.desktop.banner': banner,
      },
    },
    () => undefined,
  );
}

export function recordOnboardingFlow(attrs: OnboardingTelemetryAttributes): void {
  withSpanSync(
    'ok.desktop.onboardingConsent',
    {
      attributes: {
        'ok.desktop.flow_kind': attrs.flowKind,
        'ok.desktop.entry_point': attrs.entryPoint,
        'ok.desktop.warnings_count': Math.min(
          Math.max(0, Math.trunc(attrs.warningsCount)),
          WARNINGS_COUNT_CAP,
        ),
        'ok.desktop.ai_integrations_failed_count': Math.min(
          Math.max(0, Math.trunc(attrs.failedCount ?? 0)),
          FAILED_COUNT_CAP,
        ),
      },
    },
    () => undefined,
  );
}
