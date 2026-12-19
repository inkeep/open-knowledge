import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainDeleteRefusal, BrainDeletion } from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type QueryClient, useIsMutating, useMutation } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { use, useId, useLayoutEffect, useRef, useState } from 'react';
import { Confirmation } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { saveBrainWorkBeforeSwitch } from '@/lib/brain-session-ended';
import { brainSettingsSectionOf } from '@/lib/brain-settings-address';
import { refreshReads } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { urlNamesAnotherBrain } from '@/lib/doc-hash';
import { trashNounLabel } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { DeletionDialog } from '@/settings/kit/deletion-dialog';
import { requestArrivalFocus } from '../brain-switch';
import { localBrainPath, THIS_COMPUTER_HOME_PATH } from '../this-computer-paths';
import { LocalBrainDeletionHold, type ReleaseReopen } from './use-local-brain-open';
import { landingBridge, localBrainsBridge, windowBridge } from './window-bridge';

interface Target {
  readonly brainId: DeviceBrainId;
  readonly name: string;
  readonly folder: string | null;
}

function deletionKey(brainId: DeviceBrainId) {
  return ['delete-local-brain', brainId] as const;
}

async function deleteBrain(
  client: QueryClient,
  brainId: DeviceBrainId,
  moveFolderToTrash: boolean,
): Promise<BrainDeletion | { kind: 'unknown' }> {
  const list = thisComputerBrainsReadOptions();
  const answer = await localBrainsBridge()
    .deleteBrain({ brainId, moveFolderToTrash })
    .catch((error: unknown) => {
      console.warn('[local-brain-delete] the desktop request failed', error);
      return null;
    });
  if (answer !== null && answer.kind !== 'error') {
    refreshReads(client, [list.queryKey]);
    return answer;
  }
  await client.cancelQueries({ queryKey: list.queryKey });
  const brains = await client.query({ ...list, staleTime: 0 });
  if (brains.some((brain) => brain.id === brainId)) return { kind: 'unknown' };
  await landingBridge()
    .brainDeleted({ brain: { host: 'device', brainId } })
    .catch((error: unknown) => {
      console.warn(
        '[local-brain-delete] could not clear the deleted brain from recent items',
        error,
      );
    });
  return { kind: 'deleted', folder: null };
}

export function LocalBrainDelete({
  requested = false,
  ...target
}: Target & { readonly requested?: boolean }) {
  const { t } = useLingui();
  const [chosen, setChosen] = useState<Target | null>(requested ? target : null);
  const [lastRequested, setLastRequested] = useState(requested);
  if (requested !== lastRequested) {
    setLastRequested(requested);
    if (requested) setChosen(target);
  }
  const trigger = useRef<HTMLButtonElement>(null);
  const deleting = useIsMutating({ mutationKey: deletionKey(target.brainId) }) > 0;
  return (
    <>
      {target.folder === null ? (
        <Button
          ref={trigger}
          variant="destructive"
          aria-haspopup="dialog"
          // oxlint-disable-next-line shadcn/no-restyle -- The missing-folder action needs the destructive variant but stays neutral at rest in both themes. Forced colors hide the focus ring.
          className="bg-transparent text-muted-foreground hover:text-destructive forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid dark:bg-transparent dark:text-muted-foreground dark:hover:text-destructive"
          disabled={deleting}
          onClick={() => setChosen(target)}
        >
          <Trans>Delete brain</Trans>
        </Button>
      ) : (
        <Button
          ref={trigger}
          variant="destructive"
          size="sm"
          aria-label={t`Delete brain`}
          disabled={deleting}
          onClick={() => setChosen(target)}
        >
          <Trans>Delete</Trans>
        </Button>
      )}
      {chosen === null ? null : (
        <LocalBrainDeletion
          {...chosen}
          close={() => setChosen(null)}
          returnFocus={() => triggerOrArrivalHeading(trigger.current)}
        />
      )}
    </>
  );
}

function LocalBrainDeletion({
  brainId,
  name,
  folder,
  close,
  returnFocus,
}: Target & { close: () => void; returnFocus: () => HTMLElement | null }) {
  const { t } = useLingui();
  const router = useRouter();
  const hold = use(LocalBrainDeletionHold);
  const keepId = useId();
  const noteId = useId();
  const [choice, setChoice] = useState<'trash' | 'keep' | 'moved'>('trash');
  const trash = trashNounLabel(windowBridge().platform, t);
  const mounted = useRef(false);
  const heldForRetry = useRef<ReleaseReopen | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      heldForRetry.current?.('resume');
      heldForRetry.current = null;
    };
  }, []);

  function dialogOpen() {
    return (
      mounted.current &&
      !urlNamesAnotherBrain(localBrainPath(brainId)) &&
      (folder === null || brainSettingsSectionOf(window.location.search) !== null)
    );
  }

  const deletion = useMutation({
    mutationKey: deletionKey(brainId),
    networkMode: 'always',
    retry: false,
    onError: (error) => {
      console.warn('[local-brain-delete] could not confirm deletion', error);
    },
    mutationFn: async (moveFolderToTrash: boolean, { client }) => {
      const scope = getBrainScopeSignal();
      if (folder !== null && heldForRetry.current === null) {
        if (!(await saveBrainWorkBeforeSwitch({ unsent: 'refused' }))) return null;
      }
      if (scope.aborted || !dialogOpen()) return null;
      const release = heldForRetry.current ?? hold?.();
      heldForRetry.current = null;
      function allowRetry() {
        if (dialogOpen()) heldForRetry.current = release ?? null;
        else release?.('resume');
      }
      const answer = await deleteBrain(client, brainId, moveFolderToTrash).catch(
        (error: unknown) => {
          allowRetry();
          throw error;
        },
      );
      if (answer.kind === 'deleted') release?.('deleted');
      else allowRetry();
      return answer;
    },
    onSuccess: (answer) => {
      if (answer === null || answer.kind === 'unknown') return;
      if (answer.kind === 'refused') {
        if (!dialogOpen()) {
          toast.show({
            title: renderLocalizedMessage(msg({ message: "Couldn't delete {name}. {detail}" }), {
              name: renderEntityName(name),
              detail: refusalMessage(answer.refusal),
            }),
            tone: 'error',
          });
        } else if (
          answer.refusal.reason === 'not-deleted' &&
          answer.refusal.folder?.outcome === 'moved_to_trash'
        )
          setChoice('moved');
        return;
      }
      const outcome = answer.folder?.outcome;
      const message =
        outcome === 'moved_to_trash'
          ? msg({ message: '{name} deleted. Your folder was moved to the {trash}.' })
          : outcome === 'kept'
            ? msg({ message: '{name} deleted. Your folder was kept on this computer.' })
            : outcome === 'unconfirmed'
              ? msg({
                  message:
                    "{name} deleted. OpenKnowledge couldn't verify the folder. Check its location.",
                })
              : msg({ message: '{name} deleted' });
      toast.show({
        title: renderLocalizedMessage(message, { name: renderEntityName(name), trash }),
        tone: outcome === 'unconfirmed' ? 'warning' : 'success',
      });
      if (urlNamesAnotherBrain(localBrainPath(brainId))) return;
      requestArrivalFocus(THIS_COMPUTER_HOME_PATH);
      void router.navigate({ to: '/this-device/', replace: true });
    },
  });

  function refusalMessage(refusal: BrainDeleteRefusal) {
    switch (refusal.reason) {
      case 'busy':
      case 'not-stopped':
        if (refusal.reason === 'not-stopped' && refusal.cause === 'git-operation')
          return t`Finish the Git operation in this folder before deleting the brain.`;
        return t`This brain is busy with other work. Try again shortly.`;
      case 'folder-not-confirmed':
        if (refusal.finding === 'changed')
          return t`Something else is at this folder's location. Nothing was moved or deleted. Choose to keep the folder and try again.`;
        return t`Couldn't verify this brain's folder. Nothing was moved or deleted.`;
      case 'trash-refused':
        return t`Couldn't move the folder to the ${trash}. The brain wasn't deleted. Check the folder or choose to keep it and try again.`;
      case 'trash-unavailable':
        return t`The ${trash} is unavailable. Nothing was deleted. Choose to keep the folder and try again.`;
      case 'not-deleted':
        if (refusal.folder?.outcome === 'moved_to_trash')
          return t`Your folder was moved to the ${trash}. Try again to finish deleting the brain.`;
        break;
      case 'not-on-this-computer':
        return t`This brain is no longer available.`;
      case 'cloud-move-incomplete':
      case 'cloud-move-status-unknown':
        return t`Check the move to the cloud before deleting this brain.`;
    }
    return t`Something went wrong, and this brain wasn't deleted. Try again.`;
  }

  const answer = deletion.data;
  const unknown = deletion.isError || answer?.kind === 'unknown';
  const refusal = answer?.kind === 'refused' ? answer.refusal : null;
  const pending = deletion.isPending || answer?.kind === 'deleted';
  const failure = unknown
    ? t`We couldn't confirm whether this brain was deleted. Refresh the page or reopen the app to check before trying again.`
    : refusal === null
      ? null
      : refusalMessage(refusal);
  return (
    <Confirmation open pending={pending} onOpenChange={close}>
      <DeletionDialog
        name={name}
        description={
          <>
            <Trans>
              This permanently deletes this brain's history, comments and trash. Existing backups
              are kept.
            </Trans>{' '}
            {choice === 'moved' ? null : (
              <span id={noteId}>
                {folder === null ? (
                  <Trans>
                    The folder wasn't found. If it's on a disconnected drive, connect the drive
                    first.
                  </Trans>
                ) : choice === 'keep' ? (
                  <Trans>The folder and its files stay where they are.</Trans>
                ) : (
                  <Trans>Deleting this brain also moves this folder to the {trash}.</Trans>
                )}
              </span>
            )}
          </>
        }
        actionLabel={t`Delete brain`}
        copyLabel={t`Copy brain name`}
        finalFocus={returnFocus}
        pending={pending}
        failure={failure}
        available={!unknown && refusal?.reason !== 'not-on-this-computer'}
        onConfirm={() => deletion.mutate(folder !== null && choice === 'trash')}
        options={
          folder === null || choice === 'moved' ? null : (
            <div className="mb-2 flex flex-col gap-1 rounded-md border border-border px-3 py-2">
              <Field>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={keepId}
                    checked={choice === 'keep'}
                    disabled={pending}
                    aria-describedby={noteId}
                    onCheckedChange={(checked) => setChoice(checked ? 'keep' : 'trash')}
                  />
                  <FieldLabel htmlFor={keepId}>
                    <Trans>Keep the folder on this device</Trans>
                  </FieldLabel>
                </div>
              </Field>
              <bdi
                dir="ltr"
                translate="no"
                className="ps-6 font-mono text-xs break-all text-muted-foreground"
              >
                {escapeNameForDisplay(folder)}
              </bdi>
            </div>
          )
        }
      />
    </Confirmation>
  );
}
