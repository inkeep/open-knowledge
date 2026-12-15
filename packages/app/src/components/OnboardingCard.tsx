import { Trans, useLingui } from '@lingui/react/macro';
import { CheckIcon } from 'lucide-react';
import { useEffect, useEffectEvent, useState } from 'react';
import { OkBlob } from '@/components/OkBlob';
import { Button } from '@/components/ui/base-button';
import { Kbd } from '@/components/ui/kbd';
import { AGENT_SETUP_SHORTCUT } from '@/lib/acp/agent-setup';
import { formatShortcut, type KeyboardShortcutId } from '@/lib/keyboard-shortcuts';
import { type ChecklistSteps, checklistProgress } from '@/lib/onboarding-checklist-rules';
import { cn } from '@/lib/utils';

const SUCCESS_LINGER_MS = 4000;
const CELEBRATE_BURST_MS = 1500;
const EXIT_MS = 220;

function StepRow({
  complete,
  label,
  shortcutId,
}: {
  complete: boolean;
  label: React.ReactNode;
  shortcutId?: KeyboardShortcutId;
}) {
  return (
    <li className="flex items-center gap-2 py-0.5 text-sm">
      {complete ? (
        <span
          aria-hidden
          className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
        >
          <CheckIcon className="size-2.75" />
        </span>
      ) : (
        <span
          aria-hidden
          className="size-4.5 shrink-0 rounded-full border border-muted-foreground border-dashed"
        />
      )}
      <span className={complete ? 'flex-1 text-muted-foreground line-through' : 'flex-1'}>
        {complete ? (
          <span className="sr-only">
            <Trans>Completed:</Trans>{' '}
          </span>
        ) : null}
        {label}
      </span>
      {shortcutId ? <Kbd>{formatShortcut(shortcutId)}</Kbd> : null}
    </li>
  );
}

export function OnboardingCard({
  brain,
  file,
  invited,
  usedAgents,
  shortcuts,
  onDismiss,
  onFinished,
  lingerMs = SUCCESS_LINGER_MS,
}: {
  shortcuts: { readonly file: boolean; readonly agents: boolean };
  onDismiss: () => void;
  onFinished: () => void;
  lingerMs?: number;
} & ChecklistSteps) {
  const { t } = useLingui();
  const [celebrateSignal, setCelebrateSignal] = useState(0);
  const [exiting, setExiting] = useState(false);

  const { done, total } = checklistProgress({ brain, file, invited, usedAgents });
  const allComplete = done === total;
  const finish = useEffectEvent(onFinished);

  useEffect(() => {
    if (!allComplete) return;
    setCelebrateSignal((n) => n + 1);
    const burst = setInterval(() => setCelebrateSignal((n) => n + 1), CELEBRATE_BURST_MS);
    const startExit = setTimeout(() => {
      clearInterval(burst);
      setExiting(true);
    }, lingerMs);
    return () => {
      clearInterval(burst);
      clearTimeout(startExit);
    };
  }, [allComplete, lingerMs]);

  useEffect(() => {
    if (!exiting) return;
    const done = setTimeout(() => finish(), EXIT_MS);
    return () => clearTimeout(done);
  }, [exiting]);

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite">
        {allComplete ? t`You're all set up!` : ''}
      </div>

      {allComplete ? (
        <section
          aria-hidden
          className={cn(
            'flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-card-foreground',
            'motion-reduce:animate-none motion-reduce:duration-0',
            exiting
              ? 'animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-200'
              : 'animate-in fade-in-0 zoom-in-95 duration-300',
          )}
        >
          <OkBlob size={36} celebrateSignal={celebrateSignal} />
          <span className="font-medium text-sm">
            <Trans>You're all set up!</Trans>
          </span>
        </section>
      ) : (
        <section
          aria-labelledby="onboarding-card-heading"
          className="rounded-lg border bg-card px-4 py-3 text-card-foreground"
        >
          <header className="mb-3 flex items-center justify-between">
            <h2 id="onboarding-card-heading" className="font-medium text-sm">
              <Trans>Get set up</Trans>
            </h2>
            <span className="text-muted-foreground text-xs tabular-nums">
              {`${done} / ${total}`}
            </span>
          </header>

          <ul className="flex flex-col gap-2">
            <StepRow complete={brain} label={<Trans>Create a brain</Trans>} />
            <StepRow
              complete={file}
              label={<Trans>Create a file</Trans>}
              shortcutId={shortcuts.file ? 'new-item' : undefined}
            />
            {invited === null ? null : (
              <StepRow complete={invited} label={<Trans>Invite someone</Trans>} />
            )}
            <StepRow
              complete={usedAgents}
              label={<Trans>Use with agents</Trans>}
              shortcutId={shortcuts.agents ? AGENT_SETUP_SHORTCUT : undefined}
            />
          </ul>

          <footer className="-mb-1 mt-2 flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto px-2 py-1 text-muted-foreground text-xs"
              onClick={onDismiss}
            >
              <Trans>Dismiss</Trans>
            </Button>
          </footer>
        </section>
      )}
    </>
  );
}
