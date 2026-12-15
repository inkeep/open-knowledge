import { t } from '@lingui/core/macro';
import { type ComponentProps, isValidElement } from 'react';
import { vi } from 'vitest';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import type { DiscardRecoveryCopy, recoveredEditActions } from '../components/RecoveredEditActions';
import { type Notice, toast, toastId } from '../lib/toast';

export type RecoveredEditToastProps = ReturnType<typeof recoveredEditToastProps>;

function recoveredEditToastProps(notice: Notice) {
  const { main, others } = notice.actions as ReturnType<typeof recoveredEditActions>;
  const actions = [main, ...others];
  const save = actions.find((action) => action.key === 'save');
  const download = actions.find((action) => action.key === 'download');
  const discard = actions.find((action) => action.key === 'discard');
  if (!download || !isValidElement<ComponentProps<typeof DiscardRecoveryCopy>>(discard?.control))
    throw new Error('Expected recovery controls');
  return {
    message: renderedMessageText(notice.title),
    saveLabel: save && t(save.label),
    onSave: save?.onSelect,
    downloadLabel: t(download.label),
    onDownload: download.onSelect,
    discardLabel: t(discard.control.props.label),
    onDiscard: discard.control.props.onDiscard,
  };
}

export function shownRecoveredEditToast(id: string): RecoveredEditToastProps {
  const call = vi
    .mocked(toast.show)
    .mock.calls.findLast(([notice]) => notice.id === toastId(`recovered-edit:${id}`));
  if (call === undefined) throw new Error(`the recovered edit ${id} was not shown`);
  return recoveredEditToastProps(call[0]);
}

export function lastRecoveredEditToast(): RecoveredEditToastProps {
  const call = vi
    .mocked(toast.show)
    .mock.calls.findLast(([notice]) => notice.id?.startsWith(toastId('recovered-edit:')));
  if (call === undefined) throw new Error('no recovered edit was shown');
  return recoveredEditToastProps(call[0]);
}

export function recoveredEditToastMessages(): string[] {
  return vi.mocked(toast.show).mock.calls.map(([notice]) => renderedMessageText(notice.title));
}

export function recoveredEditToastErrors(): Notice[] {
  return vi
    .mocked(toast.show)
    .mock.calls.flatMap(([notice]) => (notice.tone === 'error' ? [notice] : []));
}
