import { createContext, use, useEffectEvent, useLayoutEffect, useState } from 'react';

interface HeldLayout {
  hosts: ReadonlyMap<HTMLElement, number>;
  panelPresent: boolean;
  togglePresent: boolean;
}

export const BeginPageActionContext = createContext<((host: HTMLElement) => () => void) | null>(
  null,
);
export const PageActionPopupContext = createContext<(() => (() => void) | undefined) | null>(null);

export function usePageActionLayout(panelPresent: boolean, togglePresent: boolean) {
  const [held, setHeld] = useState<HeldLayout | null>(null);
  function begin(host: HTMLElement) {
    setHeld((previous) => {
      const hosts = new Map(previous?.hosts);
      hosts.set(host, (hosts.get(host) ?? 0) + 1);
      return {
        hosts,
        panelPresent: previous?.panelPresent ?? panelPresent,
        togglePresent: previous?.togglePresent ?? togglePresent,
      };
    });
    return () =>
      setHeld((previous) => {
        if (!previous) return null;
        const hosts = new Map(previous.hosts);
        const count = hosts.get(host);
        if (count === undefined) return previous;
        if (count === 1) hosts.delete(host);
        else hosts.set(host, count - 1);
        return hosts.size ? { ...previous, hosts } : null;
      });
  }
  return { begin, held };
}

export function usePageActionPopup(open: boolean) {
  const begin = use(PageActionPopupContext);
  const acquire = useEffectEvent(() => begin?.());
  useLayoutEffect(() => {
    if (open) return acquire();
  }, [open]);
}

export function useAnchoredPageActionPopup() {
  const [open, setOpen] = useState(false);
  const [settled, setSettled] = useState(true);
  const shown = open || !settled;
  usePageActionPopup(shown);
  return {
    open,
    shown,
    onOpenChange(next: boolean) {
      setOpen(next);
      setSettled(false);
    },
    onOpenChangeComplete() {
      setSettled(true);
    },
  };
}
