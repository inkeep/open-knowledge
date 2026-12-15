import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Trans } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { type RefObject, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { hashFromDocPath } from '@/lib/doc-hash';
import type { WritingCarryTarget } from '@/lib/pending-brain-record';
import { writingLanded } from '@/lib/writing-move-outcome';
import { switchToBrain } from './brain-switch';
import { moveSetupWriting, type WritingAwaitingMove } from './setup-writing-move';

export function MoveSetupWritingButton({
  accountId,
  writing,
  target,
  refreshBrains,
  triggerRef,
  size,
  variant,
  description,
}: {
  accountId: string;
  writing: WritingAwaitingMove;
  target: WritingCarryTarget;
  refreshBrains: () => unknown;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  size?: 'sm';
  variant?: 'outline';
  description?: string;
}) {
  const router = useRouter();
  const [moving, setMoving] = useState(false);
  const { name, workspaceAlias, alias } = target;
  const move = async () => {
    if (moving) return;
    setMoving(true);
    const outcome = await moveSetupWriting(accountId, writing, target);
    setMoving(false);
    if (!writingLanded(outcome)) return;
    const [first] = outcome.pages;
    await switchToBrain(router, {
      workspace: workspaceAlias,
      brain: alias,
      name,
      refreshBrains,
      focus: 'heading',
      ...(first === undefined ? {} : { hash: hashFromDocPath(storedDocumentPath(first)) }),
    });
  };
  return (
    <Button
      ref={triggerRef}
      size={size}
      variant={variant}
      aria-description={description}
      aria-disabled={moving || undefined}
      onClick={() => void move()}
    >
      {moving ? <Spinner aria-hidden="true" className="size-3.5" /> : null}
      <span>
        <Trans>Move it into {name}</Trans>
      </span>
    </Button>
  );
}
