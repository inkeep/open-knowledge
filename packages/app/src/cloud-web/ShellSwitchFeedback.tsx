import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent } from 'react';
import { renderEntityName } from '@/components/entity-name';
import {
  dismissUploadsStoppedOnLeave,
  useUploadsStoppedOnLeave,
} from '@/editor/image-upload/cloud-upload-queue';
import { askToLeave } from '@/lib/leave-requests';
import { namedMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import {
  type BrainSwitchStatus,
  type UploadsPrompt,
  useBrainSwitchStatus,
  useUploadsPrompt,
} from './brain-switch';
import { assertNeverBrainSwitchStatus } from './brain-switch-state';

export function ShellSwitchStatus() {
  const { t } = useLingui();
  const status = useBrainSwitchStatus();
  const uploadsStopped = useUploadsStoppedOnLeave();
  const announce = (current: BrainSwitchStatus): string => {
    switch (current.kind) {
      case 'opening':
        return t`Opening ${current.name}`;
      case 'opened':
        return t`Opened ${current.name}`;
      case 'unavailable':
        return t`Couldn't open ${current.name}`;
      default:
        return assertNeverBrainSwitchStatus(current);
    }
  };
  const text = status === null ? '' : announce(status);
  return (
    <div data-slot="shell-switch-status" role="status" aria-live="polite" className="sr-only">
      <span>{text}</span>
      {uploadsStopped ? (
        <span>
          {' '}
          <Trans>
            Uploads still running in the brain you left were stopped. Add those files again to
            upload them.
          </Trans>
        </span>
      ) : null}
    </div>
  );
}

export function SwitchUploadsPrompt() {
  const prompt = useUploadsPrompt();
  const ask = useEffectEvent((current: UploadsPrompt) =>
    askToLeave({
      title: namedMessage(msg({ message: 'Stop uploads in {0}?' }), { 0: current.leaving }),
      description: renderLocalizedMessage(
        msg({ message: 'Switching to {0} stops the uploads still running in this brain.' }),
        { 0: renderEntityName(current.name) },
      ),
      stay: {
        label: renderLocalizedMessage(msg`Keep uploading`),
        run: () => current.answer('keep'),
      },
      leave: {
        label: renderLocalizedMessage(msg`Switch and stop uploads`),
        destructive: true,
        run: () => current.answer('stop'),
      },
    }),
  );
  useEffect(() => {
    if (prompt === null) return;
    return ask(prompt);
  }, [prompt]);
  return null;
}

export function UploadsStoppedToast() {
  const { t } = useLingui();
  const stopped = useUploadsStoppedOnLeave();
  useEffect(() => {
    if (!stopped) return;
    const toastId = toast.show({
      title: t`Uploads stopped`,
      tone: 'info',
      description: t`Uploads still running in the brain you left were stopped. Add those files again to upload them.`,
      onDismiss: dismissUploadsStoppedOnLeave,
      onExpire: dismissUploadsStoppedOnLeave,
    });
    return () => toast.clear(toastId);
  }, [stopped, t]);
  return null;
}
