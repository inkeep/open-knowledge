const TOAST_ROOM_PROPERTY = '--ok-toast-room';

const NARROW_VIEWPORT = '(max-width: 600px)';

export const TOAST_ROOM_CLASSES =
  'top-[calc(50%_-_var(--ok-toast-room,0px)_/_2)] max-h-[min(var(--ok-dialog-max-height,100dvh),calc(100dvh_-_2rem_-_var(--ok-toast-room,0px)))] transition-[top,max-height]';

export const TOAST_VIEWPORT_UNDER_DIALOG_CLASSES =
  'under-modal:[@media(max-width:600px)]:max-h-[min(50dvh,calc(100dvh_-_20rem))]';

export function publishToastRoom(viewport: HTMLElement): () => void {
  const narrow = window.matchMedia(NARROW_VIEWPORT);
  const rootStyle = document.documentElement.style;
  const measure = () => {
    const rect = viewport.getBoundingClientRect();
    if (narrow.matches && rect.height > 0) {
      rootStyle.setProperty(TOAST_ROOM_PROPERTY, `${window.innerHeight - rect.top}px`);
    } else {
      rootStyle.removeProperty(TOAST_ROOM_PROPERTY);
    }
  };
  const observer = new ResizeObserver(measure);
  observer.observe(viewport);
  narrow.addEventListener('change', measure);
  measure();
  return () => {
    observer.disconnect();
    narrow.removeEventListener('change', measure);
    rootStyle.removeProperty(TOAST_ROOM_PROPERTY);
  };
}
