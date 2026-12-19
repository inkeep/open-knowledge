import type { UseToastManagerReturnValue } from '@base-ui/react/toast';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import type { I18n, MessageDescriptor } from '@lingui/core';
import type { ReactNode } from 'react';
import { registerBrainScopeReset } from './brain-scope';

export type ToastId = string & { readonly __brand: 'ToastId' };

export function toastId(key: string): ToastId {
  return `toast:${key}` as ToastId;
}

type ActionCompletion = 'close' | 'keep';

interface SelectableAction {
  readonly ariaLabel?: (translate: I18n['_']) => string;
  readonly onSelect: (invoker: HTMLElement) => void;
  readonly busy?: boolean;
  readonly completion?: ActionCompletion;
}

export type ToastAction =
  | ({ readonly kind: 'retry'; readonly label?: string | MessageDescriptor } & SelectableAction)
  | ({
      readonly kind: 'act' | 'page' | 'leave-app';
      readonly label: string | MessageDescriptor;
    } & SelectableAction)
  | {
      readonly kind: 'external';
      readonly label: string | MessageDescriptor;
      readonly href: string;
      readonly onActivate?: () => void;
      readonly onFollow?: (accepted: boolean) => void;
      readonly completion?: ActionCompletion;
    }
  | { readonly kind: 'owned'; readonly control: ReactNode };

export type NoticeTone = 'default' | 'success' | 'info' | 'warning' | 'error';

export interface Notice {
  readonly scope?: 'brain' | 'window';
  readonly id?: ToastId;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly tone?: NoticeTone;
  readonly leading?:
    | { readonly avatar: ReactNode }
    | { readonly mascot: ReactNode }
    | 'spinner'
    | 'lock'
    | 'none';
  readonly testId?: string;
  readonly actions?: {
    readonly main: ToastAction & { readonly key?: string };
    readonly others?: readonly (ToastAction & { readonly key: string })[];
  };
  readonly lifetime?:
    | { readonly kind: 'timed'; readonly ms?: number }
    | { readonly kind: 'until-closed' | 'until-cleared' | 'loading' };
  readonly onDismiss?: () => void;
  readonly onExpire?: () => void;
}

const DEFAULT_NOTICE_DURATION = 4000;

export interface PresentedNotice extends Notice {
  readonly id: ToastId;
  readonly duration: number;
  readonly quiet: boolean;
}
type ToastHost = Pick<UseToastManagerReturnValue<PresentedNotice>, 'add' | 'close'>;

// precedent #project-scope-as-one-unit app-wide: startup warnings belong to the renderer window across brain switches.
const notices = new Map<ToastId, PresentedNotice>();
// precedent #project-scope-as-one-unit app-wide: the toast provider lives at the window root.
let host: ToastHost | undefined;

function deliver(to: ToastHost, notice: PresentedNotice) {
  to.add({
    id: notice.id,
    title: notice.title,
    description: notice.description,
    type: notice.tone,
    data: notice,
    onClose() {
      if (notices.get(notice.id) !== notice) return;
      notices.delete(notice.id);
      notice.onDismiss?.();
    },
  });
}

export function isNoticeActive(
  id: ToastId,
  lifetime?: NonNullable<Notice['lifetime']>['kind'],
): boolean {
  const notice = notices.get(id);
  return (
    notice !== undefined &&
    (lifetime === undefined || (notice.lifetime?.kind ?? 'timed') === lifetime)
  );
}

export function hasActiveNotices(): boolean {
  return notices.size > 0;
}

export function attachToastHost(to: ToastHost) {
  let attached = true;
  queueMicrotask(() => {
    if (!attached) return;
    host = to;
    for (const notice of notices.values()) deliver(to, notice);
  });
  return () => {
    attached = false;
    if (host === to) {
      host = undefined;
      notices.clear();
    }
  };
}

function publish(notice: Notice, quiet: boolean): ToastId {
  const id = notice.id ?? toastId(randomUUID());
  const { lifetime = { kind: 'timed' } } = notice;
  const ms = lifetime.kind === 'timed' ? (lifetime.ms ?? DEFAULT_NOTICE_DURATION) : 0;
  if (lifetime.kind === 'timed' && !(Number.isFinite(ms) && ms > 0))
    throw new RangeError('A timed toast needs a positive finite duration');
  const current: PresentedNotice = { ...notice, id, duration: ms, quiet };
  notices.set(id, current);
  if (host) deliver(host, current);
  return id;
}

export function showQuietFailure(
  notice: Pick<Notice, 'id' | 'title' | 'description' | 'onDismiss' | 'onExpire'>,
): ToastId {
  return publish({ ...notice, tone: 'error' }, true);
}

export const toast = {
  show(notice: Notice): ToastId {
    return publish(notice, false);
  },
  clear(id: ToastId) {
    if (notices.delete(id)) host?.close(id);
  },
  clearAccountNotices() {
    for (const notice of notices.values()) {
      if (notice.scope !== 'window') toast.clear(notice.id);
    }
  },
  clearAll() {
    notices.clear();
    host?.close();
  },
};

registerBrainScopeReset(() => {
  for (const notice of notices.values()) {
    if (notice.scope === 'brain') toast.clear(notice.id);
  }
});

export function completeNotice(notice: PresentedNotice, cause: 'action' | 'expiry') {
  if (notices.get(notice.id) !== notice) return;
  toast.clear(notice.id);
  if (cause === 'expiry') notice.onExpire?.();
}
