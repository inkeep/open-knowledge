import { t } from '@lingui/core/macro';
import * as notices from '../../../packages/app/src/lib/toast';
import { toast } from '@/lib/toast';
import { toast as notice } from '@/lib/toast';
import { toast as appToast } from '@/lib/app-toast';
import * as appToasts from '@/lib/app-toasts';

declare function errorText(value: unknown): string;
declare function humanFormat(value: unknown): string;
declare const err: Error;
declare const error: Error;
declare const e: Error;
declare const cause: unknown;
declare const saveError: Error;
declare const ex: Error;
declare const reason: Error;
declare const lastErr: Error;
declare const failed: boolean;
declare const result: { ok: false; error: string; message: string; detail: string };
declare const frame: { message: string };
declare const message: string;
declare const name: string;
declare const isError: boolean;
declare const ui: { error: (message: string) => void };

export function positives(): void {
  toast.show({ title: err.message });
  toast.show({ title: err instanceof Error ? err.message : t`Couldn't save the page.` });
  toast.show({ title: String(cause) });
  toast.show({ title: errorText(cause) });
  toast.show({ title: e.toString() });
  toast.show({ title: t`Couldn't save ${name}: ${error.message}` });
  toast.show({ title: t`Couldn't save ${name}: ${errorText(err)}` });
  toast.show({ title: `Couldn't save: ${saveError}` });
  toast.show({ title: t`Couldn't move the skill: ${result.error}` });
  toast.show({ title: result.error });
  toast.show({ title: err?.message ?? t`Couldn't sync.` });
  toast.show({ title: 'Sync stopped: ' + err.message });
  toast.show({ title: t`Couldn't save the page.`, description: err.message });
  toast.show({ title: t`Couldn't import the template.`, description: result.error });
  notice.show({ title: err.message });
  notices.toast.show({ title: err.message });
  toast.show({ title: failed && err.message });
  toast.show({ title: ex.message });
  toast.show({ title: reason.message });
  toast.show({ title: lastErr.message });
  toast.show({ title: t`Couldn't save the page.`, 'description': err.message });
}

export function negatives(): void {
  toast.show({ title: t`Couldn't save the page.` });
  toast.show({ title: t`Couldn't save ${name}.` });
  toast.show({ title: message });
  toast.show({ title: result.message });
  toast.show({ title: frame.message });
  toast.show({ title: t`Couldn't save the page.`, description: result.detail });
  toast.show({ title: t`Couldn't save the page.`, description: humanFormat(result.error) });
  toast.show({ title: isError && t`Couldn't save the page.` });
  toast.show({ title: String(name) });
  ui.error(err.message);
  appToast.show({ title: err.message });
  appToasts.toast.show({ description: err.message });
}

export function localToast(): void {
  const toast = { show: (options: { title: string }) => options.title };
  toast.show({ title: err.message });
}

export function noticeCopy() {
  notice.show({ title: err.message, description: t`Try again.` });
  notices.toast.show({ title: t`Couldn't save.`, description: String(cause) });
  notice.show({ title: t`Couldn't save.`, description: humanFormat(error) });
  notice.show({ title: <span>{message}</span>, description: result.detail });
  appToast.show({ title: err.message, description: err.message });
}

export function otherPresenter(notice: { show: (value: object) => void }) {
  notice.show({ title: err.message });
}
