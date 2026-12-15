import { type ReactNode, useId } from 'react';
import { cn } from '@/lib/utils';
import { CopyStatus, CopyTrigger } from './copy-trigger';
import { useCopyAction } from './use-copy';

export interface CopyContentProps {
  readonly text: string;
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}

export function CopyContent({ text, label, className, children }: CopyContentProps) {
  const contentId = useId();
  const action = useCopyAction(text, { valueId: contentId });
  return (
    <div className="flex w-full flex-col gap-1">
      <CopyTrigger
        label={label}
        state={action.state}
        look={{ kind: 'content', content: children, contentId }}
        onCopy={action.copy}
        className={cn('select-text', className)}
      />
      <CopyStatus state={action.state} note="line" />
    </div>
  );
}
