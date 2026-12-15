import { type RefObject, useRef, useState } from 'react';

export interface RowRemovalFocus {
  readonly rowRef: (
    key: string,
    popup: RefObject<HTMLElement | null> | null,
  ) => (row: HTMLTableRowElement) => () => void;
  readonly rowReturns: (key: string) => void;
  readonly returnRef: (key: string) => ((control: HTMLElement | null) => void) | undefined;
}

export function useRowRemovalFocus(
  handTo: (neighbor: Element | null) => HTMLElement | null,
): RowRemovalFocus {
  const handedTo = useRef(new Map<string, Element>());
  const [returning, setReturning] = useState<string | null>(null);
  return {
    rowRef: (key, popup) => (row) => () => {
      const focused = document.activeElement;
      if (!row.contains(focused) && popup?.current?.contains(focused) !== true) return;
      const target = handTo(row.nextElementSibling ?? row.previousElementSibling);
      if (target === null) return;
      target.focus();
      handedTo.current.set(key, target);
    },
    rowReturns: setReturning,
    returnRef: (key) =>
      returning === key
        ? (control) => {
            if (control === null) return;
            const focused = document.activeElement;
            if (focused === document.body || focused === handedTo.current.get(key)) control.focus();
            handedTo.current.delete(key);
            setReturning(null);
          }
        : undefined,
  };
}
