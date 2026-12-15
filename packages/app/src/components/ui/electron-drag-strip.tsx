import { isOkDesktopHost } from '@/lib/ok-desktop-host';

const DRAG_BAND_HEIGHT = 'h-12';

const DRAG_BAND_CLEARANCE =
  'max-h-[min(var(--ok-dialog-max-height,100dvh),calc(100dvh_-_6rem_-_var(--ok-toast-room,0px)))]';

export function electronDragBandClearance(): string | undefined {
  return isOkDesktopHost() ? DRAG_BAND_CLEARANCE : undefined;
}

export function ElectronDragStrip({ testId }: { testId: string }) {
  if (!isOkDesktopHost()) return null;

  return (
    <div
      aria-hidden="true"
      data-testid={testId}
      data-electron-drag=""
      className={`pointer-events-none fixed inset-x-0 top-0 z-50 ${DRAG_BAND_HEIGHT} [-webkit-app-region:drag]`}
    />
  );
}
