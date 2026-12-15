import { useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import {
  type ComposerHandOffAsk,
  type ComposerHandOffOutcome,
  CreatePromptComposer,
} from '@/components/empty-state/CreatePromptComposer';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import { HomeBlobPeek } from '@/components/home/blob/HomeBlobPeek';
import type { HomeBlob } from '@/components/home/blob/use-home-blob';
import { useMigrationPrompt } from '@/components/home/upgrade/use-earlier-version';
import {
  type MentionPageSource,
  NO_MENTION_PAGES,
} from '@/editor/composer-mention/composer-mention';
import type { PageItem } from '@/editor/extensions/wiki-link-suggestion';
import { desktopRunsAgents } from '@/lib/acp/agent-host';
import {
  type ArrivalAsk,
  forgetHomeAskFile,
  namesLeft,
  peekHomeAsk,
  rememberHomeAsk,
  settleHomeAsk,
} from '@/lib/home-ask';
import { BrainPicker } from './BrainPicker';

export interface HomeComposerBrain {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly acceptsTerminalCli?: boolean;
  readonly listPages?: (signal: AbortSignal) => Promise<PageItem[]>;
}

interface HomeComposerProps {
  readonly brains: readonly HomeComposerBrain[];
  readonly onOpen: (brain: HomeComposerBrain) => void;
  readonly blob?: HomeBlob;
  readonly seedText?: string;
  readonly finishMigration?: () => void;
}

function filesNeverReceived(recovered: ArrivalAsk, ask: ComposerHandOffAsk): string[] {
  const held = new Set(recovered.files);
  const attachedAgain = ask.files.filter((file) => !held.has(file)).map((file) => file.name);
  const droppedByReload = namesLeft(
    recovered.fileNames ?? [],
    recovered.files.map((file) => file.name),
  );
  const neverStaged = ask.seedFilesNotReceived.map((file) => file.name);
  return namesLeft([...droppedByReload, ...neverStaged], attachedAgain);
}

function isAskBox(target: EventTarget): boolean {
  return target instanceof HTMLElement && target.isContentEditable;
}

export function HomeComposer(props: HomeComposerProps) {
  if (!desktopRunsAgents()) return null;
  return (
    <ExternalHandoffGateProvider>
      <HomeComposerCard {...props} />
    </ExternalHandoffGateProvider>
  );
}

function HomeComposerCard({ brains, onOpen, blob, seedText, finishMigration }: HomeComposerProps) {
  const { t } = useLingui();
  const migrationPrompt = useMigrationPrompt();
  const [untaken, setUntaken] = useState(peekHomeAsk);
  const [untakenReleased, setUntakenReleased] = useState(false);
  const recovered = untakenReleased ? null : untaken;
  const [pickedId, setPickedId] = useState<string | null | undefined>(undefined);
  const chosenId =
    pickedId === undefined
      ? (brains.find((candidate) => candidate.path === untaken?.brainPath)?.id ?? null)
      : pickedId;
  const chosen = finishMigration
    ? null
    : (brains.find((candidate) => candidate.id === chosenId) ?? null);
  const homeTerminal = useTerminalLaunch();
  const terminalCliSource =
    chosen === null
      ? finishMigration || homeTerminal === null
        ? 'none'
        : 'confirmed'
      : chosen.acceptsTerminalCli
        ? 'confirmed'
        : 'none';
  const pages: MentionPageSource =
    chosen?.listPages === undefined
      ? NO_MENTION_PAGES
      : { kind: 'list', key: chosen.id, list: chosen.listPages };

  const handOff = (ask: ComposerHandOffAsk): ComposerHandOffOutcome => {
    if (chosen === null) return { kind: 'not-handed-off' };
    const kept = rememberHomeAsk(
      {
        brainPath: chosen.path,
        prompt: ask.instruction,
        agent: ask.agent,
        agentName: ask.agentName,
        ...(ask.doc === null ? {} : { doc: ask.doc }),
      },
      ask.files,
      recovered === null ? [] : filesNeverReceived(recovered, ask),
    );
    if (!kept)
      return {
        kind: 'refused',
        reason: t`Not sent: this request is too large to carry into the brain. Shorten it, then send.`,
      };
    onOpen(chosen);
    return { kind: 'handed-off' };
  };

  return (
    <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- focus listeners only, so Home's blob reacts to the Ask box; the box itself stays the keyboard target.
      className="relative w-full max-w-2xl self-center"
      data-testid="home-composer"
      onFocus={(event) => {
        if (isAskBox(event.target)) blob?.composerFocused(true);
      }}
      onBlur={(event) => {
        if (isAskBox(event.target)) blob?.composerFocused(false);
      }}
    >
      {blob === undefined ? null : <HomeBlobPeek blob={blob} />}
      <CreatePromptComposer
        key={finishMigration ? 'migration' : 'home'}
        scenario="home"
        className="relative z-10"
        seedText={
          finishMigration ? migrationPrompt : untaken === null ? seedText : recovered?.prompt
        }
        seedDoc={
          chosen === null || chosen.path !== recovered?.brainPath ? undefined : recovered.doc
        }
        seedFiles={finishMigration ? undefined : recovered?.files}
        onSeedFileRemoved={
          finishMigration || recovered === null
            ? undefined
            : (file) => setUntaken(forgetHomeAskFile(recovered, file))
        }
        onTransientDraftSent={finishMigration}
        onSeedReleased={
          finishMigration || untaken === null
            ? undefined
            : () => {
                setUntakenReleased(true);
                settleHomeAsk(untaken.id);
              }
        }
        target={
          finishMigration || brains.length === 0 ? undefined : (
            <BrainPicker brains={brains} chosen={chosen} onChoose={setPickedId} />
          )
        }
        handOff={handOff}
        outsideApps={chosen !== null}
        terminalCliSource={terminalCliSource}
        pages={pages}
      />
    </div>
  );
}
