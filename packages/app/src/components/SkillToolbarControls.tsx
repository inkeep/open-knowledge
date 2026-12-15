import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useSkillEditorActions } from '@/components/SkillEditorActions';
import { SkillLevelSelect } from '@/components/SkillLevelSelect';
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/base-dropdown-menu';
import { useSkillScopeMove } from '@/hooks/use-skill-scope-move';
import { machineSkillsHidden } from '@/lib/device-skills';
import { SKILL_SCOPE_ORDER, useSkillScopeLabels } from '@/lib/skill-scope';
import { foldOrder, type PageAction } from './page-action-fold';
import { useSkillUpdateActions } from './SkillUpdateActions';

function useSkillToolbarControls({
  scope,
  name,
  path,
  finalFocus,
}: {
  scope: SkillScope;
  name: string;
  path?: string;
  finalFocus: () => HTMLElement | null;
}) {
  const editorActions = useSkillEditorActions({ scope, name, path });
  const imports = useSkillUpdateActions(scope, name, path, finalFocus);
  const labels = useSkillScopeLabels();
  const move = useSkillScopeMove({ scope, name });
  const canMove = !machineSkillsHidden();

  const level: PageAction = {
    key: 'level',
    priority: foldOrder.level,
    inline: canMove && <SkillLevelSelect value={scope} onRequestMove={move.requestMove} />,
    menu: canMove && (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <Trans>Level</Trans> <span className="text-muted-foreground">{labels[scope]}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuRadioGroup
            value={scope}
            onValueChange={(next) => {
              const nextScope = SKILL_SCOPE_ORDER.find((value) => value === next);
              if (nextScope) move.requestMove(nextScope);
            }}
          >
            {SKILL_SCOPE_ORDER.map((value) => (
              <DropdownMenuRadioItem key={value} value={value}>
                {labels[value]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    ),
  };
  return {
    controls: [level, ...editorActions.controls, ...imports.controls],
    dialogs: (
      <>
        {move.dialog}
        {editorActions.dialogs}
        {imports.dialog}
      </>
    ),
  };
}

export type SkillToolbarState = readonly PageAction[];

export function SkillToolbarController({
  children,
  ...props
}: Parameters<typeof useSkillToolbarControls>[0] & {
  children: (state: SkillToolbarState) => ReactNode;
}) {
  const { controls, dialogs } = useSkillToolbarControls(props);
  return (
    <>
      {children(controls)}
      {dialogs}
    </>
  );
}
