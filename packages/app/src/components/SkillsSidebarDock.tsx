import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronRight, CircleHelp, Compass, SquarePen } from 'lucide-react';
import { Suspense, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { AddSkillTab } from '@/components/ImportSkillDialog';
import { PendingBrainNotice } from '@/components/PendingBrainNotice';
import { SidebarToolbarButton } from '@/components/SidebarToolbarButton';
import { SkillsSidebarSection } from '@/components/SkillsSidebarSection';
import {
  clampSkillsDockHeight,
  SKILLS_DOCK_MIN_HEIGHT,
  skillsDockMaxHeight,
  subscribeSkillsDockExpanded,
} from '@/components/skills-dock-expanded-store';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { useDocumentAccess } from '@/editor/document-access';
import { useCreateBlankSkill } from '@/hooks/use-create-blank-skill';
import { useOpenSkill } from '@/hooks/use-open-skill';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { cn } from '@/lib/utils';
import { useDeviceChoice } from '@/settings/root/device-choices';

const ImportSkillDialog = lazyWithPreload(() =>
  import('@/components/ImportSkillDialog').then((m) => ({ default: m.ImportSkillDialog })),
);
const SkillsHowToUseDialog = lazyWithPreload(() =>
  import('@/components/SkillsHowToUseDialog').then((m) => ({ default: m.SkillsHowToUseDialog })),
);

const RESIZE_STEP = 32;
const COLLAPSE_DRAG_SLACK = 40;

export function SkillsSidebarDock({ filesOpen = true }: { filesOpen?: boolean } = {}) {
  const { t } = useLingui();
  const dockChoice = { setting: t`Skills Studio panel`, completionNotice: 'feature' } as const;
  const [expanded, setExpanded] = useDeviceChoice('skills.dockExpanded', dockChoice);
  const [savedHeight, saveHeight] = useDeviceChoice('skills.dockHeight', dockChoice);
  const [dragHeight, setDragHeight] = useState<number | undefined>(undefined);
  const height = dragHeight === undefined ? savedHeight : dragHeight;
  const [measured, setMeasured] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [addTab, setAddTab] = useState<AddSkillTab | null>(null);
  const [howToUseOpen, setHowToUseOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const { createBlank } = useCreateBlankSkill();
  const openSkill = useOpenSkill();
  const { canEdit } = useDocumentAccess();
  const settingUp = usePresentedPendingBrain() !== null;

  const onOpenRequest = useEffectEvent((open: boolean) => {
    if (open !== expanded) setExpanded(open);
  });
  useEffect(() => subscribeSkillsDockExpanded(onOpenRequest), []);

  const heightRef = useRef(height);
  useEffect(() => {
    heightRef.current = height;
  });
  useEffect(() => {
    const el = contentRef.current;
    if (!expanded || el === null) return;
    const observer = new ResizeObserver(() => {
      if (heightRef.current !== null) return;
      const next = el.getBoundingClientRect().height;
      if (next > 0) setMeasured(Math.round(next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded]);

  const resizeBy = (delta: number, from: number) => {
    return clampSkillsDockHeight(from + delta, window.innerHeight);
  };
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const collapseFromResize = (opts: { restoreFocus?: boolean } = {}) => {
    setDragHeight(undefined);
    setExpanded(false);
    if (opts.restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setDragging(true);
    const startY = event.clientY;
    const startHeight =
      contentRef.current?.getBoundingClientRect().height ?? SKILLS_DOCK_MIN_HEIGHT;
    let latest = clampSkillsDockHeight(startHeight, window.innerHeight);
    let raw = startHeight;
    const onMove = (e: PointerEvent) => {
      raw = startHeight + (startY - e.clientY);
      latest = resizeBy(startY - e.clientY, startHeight);
      setDragHeight(latest);
    };
    const end = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      setDragging(false);
      if (raw < SKILLS_DOCK_MIN_HEIGHT - COLLAPSE_DRAG_SLACK) {
        collapseFromResize();
        return;
      }
      saveHeight(latest);
      setDragHeight(undefined);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      className={cn(
        'group/skills-dock flex min-h-0 flex-col',
        !expanded ? 'shrink-0' : filesOpen ? 'shrink' : 'flex-1',
      )}
      data-testid="skills-dock"
    >
      {expanded && filesOpen ? (
        // biome-ignore lint/a11y/useSemanticElements: the suggested <hr> is a thematic break — a non-interactive, unfocusable element with no value. This separator is a focusable window splitter that reports and changes a size.
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t`Resize skills panel`}
          aria-valuenow={Math.max(SKILLS_DOCK_MIN_HEIGHT, height ?? measured ?? 0)}
          aria-valuemin={SKILLS_DOCK_MIN_HEIGHT}
          aria-valuemax={
            typeof window === 'undefined' ? undefined : skillsDockMaxHeight(window.innerHeight)
          }
          tabIndex={0}
          data-testid="skills-dock-resize"
          data-dragging={dragging ? '' : undefined}
          className="relative -mt-1 h-2 shrink-0 cursor-row-resize after:pointer-events-none after:absolute after:inset-x-0 after:top-1/2 after:h-0.5 after:-translate-y-1/2 after:bg-primary after:opacity-0 after:transition-opacity after:duration-150 after:ease-out motion-reduce:after:transition-none hover:after:opacity-100 focus-visible:after:opacity-100 data-[dragging]:after:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring [-webkit-app-region:no-drag]"
          onPointerDown={startResize}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            const from =
              contentRef.current?.getBoundingClientRect().height ?? SKILLS_DOCK_MIN_HEIGHT;
            if (e.key === 'ArrowDown' && from <= SKILLS_DOCK_MIN_HEIGHT) {
              collapseFromResize({ restoreFocus: true });
              return;
            }
            saveHeight(resizeBy(e.key === 'ArrowUp' ? RESIZE_STEP : -RESIZE_STEP, from));
          }}
        />
      ) : null}
      <div className="flex items-center gap-1 px-2 py-1.5">
        <CollapsibleTrigger
          ref={triggerRef}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ChevronRight className="size-4 shrink-0 text-tree-muted transition-transform group-data-open/skills-dock:rotate-90 motion-reduce:transition-none" />
          <span className="truncate text-sm font-normal">
            <Trans>Skills Studio</Trans>
          </span>
        </CollapsibleTrigger>
        {canEdit && !settingUp ? (
          <>
            {/* biome-ignore lint/a11y/useSemanticElements: same call as the Files toolbar above — a toolbar cluster is not a form-control set. */}
            <div
              role="group"
              aria-label={t`Skills toolbar`}
              data-testid="skills-dock-toolbar"
              className="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within/skills-dock:opacity-100 group-hover/skills-dock:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none [&>*]:[-webkit-app-region:no-drag]"
            >
              <DockAction
                icon={SquarePen}
                label={t`New skill`}
                onClick={() => {
                  if (!expanded) setExpanded(true);
                  void createBlank('project');
                }}
                testId="skills-dock-new"
              />
              <DockAction
                icon={Compass}
                label={t`Explore skills`}
                onClick={() => setAddTab('skills-sh')}
                testId="skills-dock-explore"
              />
            </div>
          </>
        ) : null}
        <div className="flex items-center opacity-0 transition-opacity group-focus-within/skills-dock:opacity-100 group-hover/skills-dock:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none [&>*]:[-webkit-app-region:no-drag]">
          <DockAction
            icon={CircleHelp}
            label={t`How to use skills`}
            onClick={() => setHowToUseOpen(true)}
            testId="skills-dock-how-to-use"
          />
        </div>
      </div>
      <CollapsibleContent
        ref={contentRef}
        className={cn(
          'overflow-auto subtle-scrollbar',
          !filesOpen ? 'min-h-0 flex-1' : 'data-open:max-h-[70vh]',
        )}
        style={!filesOpen ? undefined : height !== null ? { height } : { maxHeight: '45vh' }}
      >
        {settingUp ? <PendingBrainNotice /> : <SkillsSidebarSection dockExpanded={expanded} />}
      </CollapsibleContent>
      {addTab !== null ? (
        <Suspense fallback={null}>
          <ImportSkillDialog
            defaultScope="project"
            defaultTab={addTab}
            open
            onOpenChange={(open) => {
              if (!open) setAddTab(null);
            }}
            onImported={({ scope, name }) => {
              setAddTab(null);
              openSkill(scope, name);
            }}
          />
        </Suspense>
      ) : null}
      {howToUseOpen ? (
        <Suspense fallback={null}>
          <SkillsHowToUseDialog open onOpenChange={setHowToUseOpen} />
        </Suspense>
      ) : null}
    </Collapsible>
  );
}

function DockAction({
  icon,
  label,
  onClick,
  testId,
}: {
  icon: typeof SquarePen;
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return <SidebarToolbarButton icon={icon} label={label} onClick={onClick} data-testid={testId} />;
}
