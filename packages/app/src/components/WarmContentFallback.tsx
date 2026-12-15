import { useLingui } from '@lingui/react/macro';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast, toastId } from '@/lib/toast';

const WARM_INPUT_REFUSAL_TOAST_ID = toastId('warm-content-input-refusal');

function ownsEditingInput(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, button, a[href], summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="switch"], [role="option"], [role="treeitem"], [role="slider"], [role="spinbutton"], [role="combobox"]',
    ) !== null
  );
}

function isEditingKey(event: KeyboardEvent): boolean {
  if (event.isComposing || event.metaKey) return false;
  if (event.key.length === 1) {
    if (!event.ctrlKey && !event.altKey) return true;
    if (event.getModifierState('AltGraph')) return true;
    return event.altKey && !event.ctrlKey && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  }
  if (event.ctrlKey || event.altKey) return false;
  return ['Enter', 'Backspace', 'Delete'].includes(event.key);
}

export function WarmContentFallback({ html, isActive }: { html: string; isActive: boolean }) {
  const { t } = useLingui();
  const warnedRef = useRef(false);
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    setAnnouncement(t`Loading document`);
  }, [t]);

  useLayoutEffect(() => {
    if (!isActive) return;

    const warnOnce = (event: Event) => {
      if (warnedRef.current || ownsEditingInput(event.target)) return;
      if (event instanceof KeyboardEvent && !isEditingKey(event)) return;
      warnedRef.current = true;
      toast.show({
        title: t`Some typing wasn't entered because the document was still loading. Check your document and try again.`,
        tone: 'warning',
        id: WARM_INPUT_REFUSAL_TOAST_ID,
      });
    };

    window.addEventListener('keydown', warnOnce);
    window.addEventListener('paste', warnOnce);
    window.addEventListener('compositionstart', warnOnce);
    window.addEventListener('beforeinput', warnOnce);
    return () => {
      window.removeEventListener('keydown', warnOnce);
      window.removeEventListener('paste', warnOnce);
      window.removeEventListener('compositionstart', warnOnce);
      window.removeEventListener('beforeinput', warnOnce);
    };
  }, [isActive, t]);

  return (
    <>
      <div className="tiptap-editor h-full pointer-events-none" aria-busy="true">
        <div className="sticky top-2 z-10 flex h-0 justify-end pe-2">
          <span
            data-testid="warm-content-loading-badge"
            className="rounded-full border bg-background/90 px-2.5 py-1 text-xs font-medium text-muted-foreground shadow-sm backdrop-blur-sm"
          >
            {t`Loading document`}
          </span>
        </div>
        <div aria-hidden="true">
          <div
            className="tiptap ProseMirror tiptap-editor-portal-content"
            // oxlint-disable-next-line react/no-danger -- editor.getHTML() routes through DOMSerializer.serializeFragment — attribute values via setAttribute(), text via createTextNode(); both escape correctly
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </>
  );
}
