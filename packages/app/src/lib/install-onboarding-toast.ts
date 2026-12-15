import { msg, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react';
import { createElement, type ReactNode } from 'react';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { toast, toastId } from '@/lib/toast';

const TOAST_DURATION_MS = 4000;
const STICKY_TOAST_DURATION_MS = 24 * 60 * 60 * 1000;

function separateLines(lines: readonly string[]): ReactNode {
  return lines.map((line, index) => createElement('div', { key: index }, line));
}

export function installOnboardingToastListener(opts: {
  bridge: OkDesktopBridge | undefined;
}): (() => void) | undefined {
  const bridge = opts.bridge;
  if (!bridge) return undefined;
  if (!bridge.onboarding) return undefined;
  return bridge.onboarding.onToast((payload) => {
    if (payload.kind === 'ancestor-promote') {
      const ancestorPath = payload.ancestorPath;
      toast.show({
        title: t`Opened existing OpenKnowledge brain at ${ancestorPath}`,
        tone: 'success',
        lifetime: { kind: 'timed', ms: TOAST_DURATION_MS },
      });
      return;
    }
    if (payload.kind === 'startup-reclaim') {
      const summary = payload.path.status === 'none' ? '' : payload.path.summary;
      const message =
        payload.path.status === 'failed'
          ? t`PATH install failed: ${summary}`
          : payload.path.status === 'none'
            ? t`OpenKnowledge integrations checked.`
            : summary;
      const hasFailure = payload.path.status === 'failed' || payload.path.status === 'partial';
      const pathTouched = payload.path.status !== 'none';
      toast.show({
        title: message,
        tone: hasFailure ? 'error' : 'success',
        lifetime: {
          kind: 'timed',
          ms: hasFailure || pathTouched ? STICKY_TOAST_DURATION_MS : TOAST_DURATION_MS,
        },
      });
      return;
    }
    if (payload.kind === 'retired-env-vars') {
      toast.show({
        id: toastId('retired-env-vars'),
        scope: 'window',
        title: createElement(
          Trans,
          msg`OpenKnowledge no longer reads these environment variables. Set the new names instead.`,
        ),
        description: separateLines(
          payload.renames.map(({ retired, replacement }) => `${retired} → ${replacement}`),
        ),
        tone: 'warning',
        lifetime: { kind: 'timed', ms: STICKY_TOAST_DURATION_MS },
      });
      return;
    }
  });
}
