import { t } from '@lingui/core/macro';
import { scheduleClipboardWrite } from '@/lib/share/clipboard-adapter';
import { toast } from '@/lib/toast';

export function copyTextWithToast(
  text: string,
  copied: string,
  failed: string,
  { showText = true }: { readonly showText?: boolean } = {},
): void {
  void scheduleClipboardWrite(text).then(
    () => {
      toast.show({
        title: copied,
        tone: 'success',
        description: showText ? text : undefined,
      });
    },
    (error: unknown) => {
      console.warn('[copyTextWithToast] clipboard write failed:', error);
      toast.show({ title: failed, tone: 'error' });
    },
  );
}

export function copyLinkWithToast(link: string | (() => string)): void {
  let text: string;
  try {
    text = typeof link === 'function' ? link() : link;
  } catch (error) {
    console.warn('[copyLinkWithToast] no link to copy:', error);
    toast.show({ title: t`Couldn't copy the link`, tone: 'error' });
    return;
  }
  copyTextWithToast(text, t`Link copied`, t`Couldn't copy the link`);
}

export function copyFullPathWithToast(path: string): void {
  copyTextWithToast(path, t`Full path copied`, t`Couldn't copy the full path`);
}

export function copyRelativePathWithToast(path: string): void {
  copyTextWithToast(path, t`Relative path copied`, t`Couldn't copy the relative path`);
}
