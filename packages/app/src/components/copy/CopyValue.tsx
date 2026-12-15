import { type ReactNode, useRef } from 'react';
import { CopyStatus, CopyTrigger } from './copy-trigger';
import { selectForManualCopy, useCopy } from './use-copy';

export interface CopyValueProps {
  readonly text: string;
  readonly label: string;
  readonly children: ReactNode;
  readonly size?: 'icon-xs' | 'icon-sm';
}

export function CopyValue({ text, label, children, size = 'icon-xs' }: CopyValueProps) {
  const valueRef = useRef<HTMLSpanElement>(null);
  const { state, copy } = useCopy(text, {
    onFailed: () => selectForManualCopy(valueRef.current),
  });
  return (
    <span data-slot="copy-value" className="inline-flex max-w-full flex-col align-middle">
      <span className="flex max-w-full items-center gap-1">
        <span ref={valueRef} className="min-w-0">
          {children}
        </span>
        <CopyTrigger
          label={label}
          state={state}
          look={{
            kind: 'icon',
            size,
            glyph: 'copy',
            glyphSize: size === 'icon-sm' ? 'size-4' : 'size-3.5',
          }}
          onCopy={copy}
          className="shrink-0"
        />
      </span>
      <CopyStatus state={state} note="line" />
    </span>
  );
}
