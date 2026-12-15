import type { SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import { t } from '@lingui/core/macro';
import { toast, toastId } from '@/lib/toast';
import { i18n } from './i18n';

const NOTICE_ID = toastId('ok-locale-load-failed');

export interface LocaleLoadFailureNotice {
  locale: SupportedLocale;
  reload?: () => void;
}

function reloadDocument(): void {
  window.location.reload();
}

export function showLocaleLoadFailureNotice({
  locale,
  reload = reloadDocument,
}: LocaleLoadFailureNotice): void {
  const language = new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(locale) ?? locale;

  toast.show({
    title: t`Couldn't switch to ${language}.`,
    tone: 'error',
    id: NOTICE_ID,
    description: t`The interface is still in the language you were reading. Check your connection, then reload to try again.`,
    actions: { main: { kind: 'act', label: t`Reload`, onSelect: reload } },
  });
}

export function dismissLocaleLoadFailureNotice(): void {
  toast.clear(NOTICE_ID);
}
