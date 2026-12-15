import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import { CircleAlert, FilePlus, FolderInput } from 'lucide-react';
import { Fragment, use, useEffect, useId, useRef } from 'react';
import { AGENT_CLUSTER_MAX, AgentBrandIcon } from '@/components/AgentIconCluster';
import { useSkillActions } from '@/components/skill-actions';
import { ToolbarFocusContext } from '@/components/toolbar-focus-context';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Spinner } from '@/components/ui/spinner';
import { useSkills } from '@/hooks/use-skills';
import { useCanChangeSkillsIn } from '@/lib/skill-change-access';
import { useSkillMoveToAgents } from '@/lib/skill-move-to-agents';
import { skillClusterHosts, skillEntryFor, skillFolderRoots } from '@/lib/skill-scope';
import { foldOrder, type PageAction } from './page-action-fold';

function SkillFolderIcons({ skill }: { skill: SkillsListEntry }) {
  const { t } = useLingui();
  const hosts = skillClusterHosts(skill);
  if (hosts.length === 0) return null;
  const folders = skillFolderRoots(skill).join(', ');
  const title = t`In ${folders}`;
  const overflow = hosts.length - AGENT_CLUSTER_MAX;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={title}
            data-testid="skill-folder-icons"
            className="flex shrink-0 items-center gap-1 px-1 text-muted-foreground text-xs"
          />
        }
      >
        {hosts.slice(0, AGENT_CLUSTER_MAX).map((host) => (
          <AgentBrandIcon key={host} host={host} aria-hidden="true" className="size-3.5 shrink-0" />
        ))}
        {overflow > 0 ? <span aria-hidden="true">+{overflow}</span> : null}
      </TooltipTrigger>
      <TooltipContent side="bottom">{title}</TooltipContent>
    </Tooltip>
  );
}

export function useSkillEditorActions({
  scope,
  name,
  path,
  showNewFile = true,
}: {
  scope: SkillScope;
  name: string;
  path?: string;
  showNewFile?: boolean;
}) {
  const { t } = useLingui();
  const skillsState = useSkills();
  const actions = useSkillActions();
  const canChange = useCanChangeSkillsIn()(scope);

  const entry = skillEntryFor(
    skillsState.status === 'ready' ? skillsState.data : undefined,
    scope,
    name,
    path,
  );
  const skill: SkillsListEntry = entry ?? {
    scope,
    name,
    path: name,
    description: '',
    installed: false,
    hosts: [],
  };
  const moveToAgents = useSkillMoveToAgents(skill);
  const offered = entry !== undefined && canChange && moveToAgents.offered;
  const moving = moveToAgents.state.kind === 'moving';
  const failure = moveToAgents.state.kind === 'failed' ? moveToAgents.state : null;
  const moved = moveToAgents.state.kind === 'moved';
  const failureId = useId();
  const newFileRef = useRef<HTMLButtonElement>(null);
  const moveRef = useRef<HTMLButtonElement>(null);
  const resolveToolbarFocus = use(ToolbarFocusContext);
  const startedFrom = useRef<Element | null>(null);
  const settled = moved || failure !== null;
  useEffect(() => {
    const origin = startedFrom.current;
    if (!settled || origin === null) return;
    startedFrom.current = null;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active !== origin) return;
      const target = [moveRef.current, newFileRef.current, resolveToolbarFocus?.() ?? null].find(
        (candidate) => candidate?.checkVisibility({ visibilityProperty: true }),
      );
      if (target !== origin || active !== origin) target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [settled, resolveToolbarFocus]);
  const startMove = () => {
    startedFrom.current = document.activeElement;
    moveToAgents.move();
  };

  const moveLabel = moving ? <Trans>Moving to .agents</Trans> : <Trans>Move to .agents</Trans>;
  const moveIcon = moving ? (
    <Spinner aria-hidden="true" className="size-4" />
  ) : (
    <FolderInput aria-hidden="true" />
  );
  const moveButton = (
    <Button
      ref={moveRef}
      variant="ghost"
      size="sm"
      className={
        failure !== null
          ? 'shrink-0 text-destructive data-disabled:pointer-events-auto data-disabled:hover:bg-transparent! data-disabled:hover:text-destructive! data-disabled:active:translate-y-0!'
          : 'shrink-0'
      }
      disabled={moving || (failure !== null && !failure.retryable)}
      focusableWhenDisabled
      aria-describedby={failure !== null ? failureId : undefined}
      onClick={startMove}
    />
  );

  const controls: PageAction[] = [
    {
      key: 'folders',
      priority: foldOrder.page,
      inline: entry && <SkillFolderIcons skill={entry} />,
      menu:
        entry && skillClusterHosts(entry).length > 0 ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel className="flex items-center gap-1">
              <SkillFolderIcons skill={entry} />
              <span className="text-muted-foreground text-xs">
                {skillFolderRoots(entry).join(', ')}
              </span>
            </DropdownMenuLabel>
          </DropdownMenuGroup>
        ) : null,
    },
    {
      key: 'move',
      priority: foldOrder.move,
      inline: (
        <>
          {offered ? (
            <Tooltip>
              <TooltipTrigger render={moveButton}>
                {failure === null ? (
                  <>
                    {moveIcon}
                    <span>{moveLabel}</span>
                  </>
                ) : (
                  <>
                    <CircleAlert aria-hidden="true" />
                    <span>
                      {failure.retryable ? <Trans>Try again</Trans> : <Trans>Couldn't move</Trans>}
                    </span>
                  </>
                )}
              </TooltipTrigger>
              {failure !== null ? (
                <TooltipContent side="bottom" className="flex-col items-start">
                  <span>{failure.content}</span>
                  {failure.detail ? <span className="opacity-80">{failure.detail}</span> : null}
                </TooltipContent>
              ) : null}
            </Tooltip>
          ) : null}
          {offered && failure !== null ? (
            <span id={failureId} className="sr-only">
              {[...failure.sentences.map((sentence) => t(sentence)), failure.detail]
                .filter(Boolean)
                .join(' ')}
            </span>
          ) : null}
        </>
      ),
      menu:
        offered && failure !== null ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel className="max-w-72 text-destructive **:data-[slot=entity-name]:font-semibold">
              {failure.content}
            </DropdownMenuLabel>
            {failure.detail ? (
              <DropdownMenuLabel className="max-w-72 font-normal text-muted-foreground text-xs">
                {failure.detail}
              </DropdownMenuLabel>
            ) : null}
            {failure.retryable ? (
              <DropdownMenuItem onClick={startMove}>
                {moveIcon}
                <Trans>Try again</Trans>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuGroup>
        ) : offered ? (
          <DropdownMenuItem disabled={moving} onClick={startMove}>
            {moveIcon}
            {moveLabel}
          </DropdownMenuItem>
        ) : null,
    },
    {
      key: 'new-file',
      priority: foldOrder.page,
      inline: showNewFile && (
        <Button
          ref={newFileRef}
          variant="ghost"
          size="icon-sm"
          className="shrink-0 text-muted-foreground"
          onClick={() => actions.requestFileCreate(skill)}
          title={t`New file in this skill`}
          aria-label={t`New file in this skill`}
          data-testid="skill-editor-new-file"
        >
          <FilePlus className="size-4" aria-hidden="true" />
        </Button>
      ),
      menu: showNewFile && (
        <DropdownMenuItem
          onClick={() => actions.requestFileCreate(skill)}
          data-testid="skill-editor-new-file"
        >
          <FilePlus aria-hidden="true" />
          <Trans>New file in this skill</Trans>
        </DropdownMenuItem>
      ),
    },
  ];
  return { controls, dialogs: actions.dialogs };
}

export function SkillEditorActions(
  props: Parameters<typeof useSkillEditorActions>[0] & { menu?: boolean },
) {
  const controller = useSkillEditorActions(props);
  return (
    <>
      {props.menu ? (
        controller.controls.map(({ key, menu }) => <Fragment key={key}>{menu}</Fragment>)
      ) : (
        <div className="flex min-w-0 items-center gap-1">
          {controller.controls.map(({ key, inline }) => (
            <Fragment key={key}>{inline}</Fragment>
          ))}
        </div>
      )}
      {controller.dialogs}
    </>
  );
}
