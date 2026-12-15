import { createContext, type ReactNode, use, useRef } from 'react';

const ViewOnlyRowFocus = createContext<((row: HTMLElement | null) => void) | null>(null);

export function useViewOnlyRowFocus(): ((row: HTMLElement | null) => void) | undefined {
  return use(ViewOnlyRowFocus) ?? undefined;
}

export function SettingsViewOnlySwitch({
  viewOnly,
  editable,
  view,
}: {
  readonly viewOnly: boolean;
  readonly editable: ReactNode;
  readonly view: ReactNode;
}) {
  const focusInControl = useRef(false);
  const focusLeftWithControl = useRef(false);

  if (viewOnly) {
    return (
      <ViewOnlyRowFocus
        value={(row) => {
          focusInControl.current = false;
          if (row === null || !focusLeftWithControl.current) return;
          focusLeftWithControl.current = false;
          row.focus();
        }}
      >
        {view}
      </ViewOnlyRowFocus>
    );
  }

  return (
    <div
      ref={() => () => {
        focusLeftWithControl.current = focusInControl.current;
      }}
      onFocusCapture={() => {
        focusInControl.current = true;
      }}
      onBlurCapture={() => {
        focusInControl.current = false;
      }}
    >
      {editable}
    </div>
  );
}
