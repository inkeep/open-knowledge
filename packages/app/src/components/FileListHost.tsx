import { createContext, type ReactNode, use, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  composedContains,
  moveHostPreservingScroll,
  observeHostScrollRestore,
} from '@/lib/preserve-subtree-scroll';

const FileListHostContext = createContext<HTMLElement | null>(null);
type FileListParkingRef = { current: HTMLElement | null };
const FileListParkingContext = createContext<FileListParkingRef | null>(null);

function createFileListHostElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const host = document.createElement('div');
  host.className = 'contents';
  host.setAttribute('data-file-list-host', '');
  return host;
}

export function FileListHostProvider({
  enabled,
  fileList,
  children,
}: {
  readonly enabled: boolean;
  readonly fileList: ReactNode;
  readonly children: ReactNode;
}) {
  const [host] = useState(createFileListHostElement);
  const [parking, setParking] = useState<HTMLElement | null>(null);
  const parkingRef = useRef<HTMLElement | null>(null);
  const activeHost = enabled ? host : null;
  useLayoutEffect(() => {
    parkingRef.current = parking;
    return () => {
      if (parkingRef.current === parking) parkingRef.current = null;
    };
  }, [parking]);
  return (
    <FileListHostContext value={activeHost}>
      <FileListParkingContext value={parkingRef}>
        <div ref={setParking} className="contents" data-file-list-parking="" />
        {activeHost != null ? createPortal(fileList, activeHost) : null}
        {children}
      </FileListParkingContext>
    </FileListHostContext>
  );
}

export function useFileListHost(): HTMLElement | null {
  return use(FileListHostContext);
}

export function useAttachFileListHost(
  host: HTMLElement | null,
  slot: HTMLElement | null,
): (detachingSlot: HTMLElement) => void {
  const focusedControl = useRef<HTMLElement | null>(null);
  const hostRef = useRef(host);
  const parkingRef = use(FileListParkingContext);
  const moving = useRef(false);
  useLayoutEffect(() => {
    hostRef.current = host;
  }, [host]);
  const [prepareForMove] = useState(() => (detachingSlot: HTMLElement) => {
    const control = focusedControl.current;
    if (control != null && composedContains(detachingSlot, control)) moving.current = true;
    const currentHost = hostRef.current;
    const parking = parkingRef?.current;
    if (currentHost != null && parking != null && composedContains(detachingSlot, currentHost)) {
      moveHostPreservingScroll(currentHost, parking, true);
    }
  });
  useLayoutEffect(() => {
    const trackFocus = (event: FocusEvent) => {
      if (event.target === document.body) return;
      if (moving.current) return;
      const target = event.composedPath()[0];
      focusedControl.current =
        target instanceof HTMLElement && host != null && composedContains(host, target)
          ? target
          : null;
    };
    const clearFocus = (event: FocusEvent) => {
      if (!moving.current && event.composedPath()[0] === focusedControl.current)
        focusedControl.current = null;
    };
    document.addEventListener('focusin', trackFocus, true);
    document.addEventListener('focusout', clearFocus, true);
    return () => {
      document.removeEventListener('focusin', trackFocus, true);
      document.removeEventListener('focusout', clearFocus, true);
    };
  }, [host]);
  useLayoutEffect(() => {
    if (host == null || slot == null) return;
    moving.current = true;
    if (host.parentElement !== slot) {
      moveHostPreservingScroll(host, slot, true);
    }
    const control = focusedControl.current;
    if (
      control?.isConnected &&
      composedContains(host, control) &&
      host.closest('[inert]') == null &&
      control.closest('[inert]') == null
    ) {
      control.focus({ preventScroll: true });
    }
    moving.current = false;
    return observeHostScrollRestore(host, slot);
  }, [host, slot]);
  return prepareForMove;
}
