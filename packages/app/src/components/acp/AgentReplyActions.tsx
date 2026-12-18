import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { CopyButton } from '@/components/copy/CopyButton';

export function AgentReplyActions({ text }: { text: string }): ReactNode {
  const { t } = useLingui();
  return (
    <div
      className="mt-1 flex items-center gap-1 text-muted-foreground opacity-0 transition-opacity focus-within:opacity-100 group-hover/agent-reply:opacity-100 has-data-copy-state:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100 any-pointer-coarse:opacity-100"
      data-testid="agent-thread-agent-reply-actions"
    >
      <CopyButton text={text} label={t`Copy reply`} />
    </div>
  );
}
