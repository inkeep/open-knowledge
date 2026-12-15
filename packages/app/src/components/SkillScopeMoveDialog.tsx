import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { Trans } from '@lingui/react/macro';
import { useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { useMoveSkillScope } from '@/hooks/use-move-skill-scope';
import { useSkillScopeLabels } from '@/lib/skill-scope';
import { usePageActionPopup } from './page-action-interaction';

export interface SkillScopeMoveTarget {
  scope: SkillScope;
  name: string;
  toScope: SkillScope;
}

export function SkillScopeMoveDialog({
  target,
  onOpenChange,
}: {
  target: SkillScopeMoveTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const scopeLabels = useSkillScopeLabels();
  const moveScope = useMoveSkillScope();
  const [moving, setMoving] = useState(false);
  usePageActionPopup(target !== null);
  if (!target) return null;
  const { scope, name, toScope } = target;

  return (
    <Dialog open onOpenChange={(open) => !open && !moving && onOpenChange(false)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <Trans>Move to {scopeLabels[toScope]}?</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              This moves {renderEntityName(name)} and its files from {scopeLabels[scope]} to{' '}
              {scopeLabels[toScope]}. It isn't added to any other agent folder.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogCancel disabled={moving}>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <Button
            data-testid="skill-scope-move-confirm"
            disabled={moving}
            onClick={async () => {
              setMoving(true);
              await moveScope({ scope, name }, toScope);
              setMoving(false);
              onOpenChange(false);
            }}
          >
            <Trans>Move</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
