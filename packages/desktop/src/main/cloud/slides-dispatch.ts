import {
  SlidePreviewCommandSchema,
  SlidePreviewError,
} from '@inkeep/openknowledge-core/slides-preview';
import type { RequestChannels } from '../../shared/ipc-channels.ts';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import { getLogger } from '../desktop-logger.ts';
import { logIpcError } from '../ipc-log.ts';
import { senderIsMainFrame } from './ipc.ts';
import {
  type CloudDeckBrain,
  cloudDeckBrain,
  type LocalCloudSlides,
  SlideAccountRefusal,
  type SlideAccountRefusalCause,
} from './local-slides.ts';
import {
  cloudWindowSpecFor,
  type ShownCloudBrain,
  showsUnder,
  type WindowShownBrain,
} from './shown-cloud-windows.ts';
import { type SlideRefusalEpisode, slideRefusalEpisode } from './slide-refusal-episode.ts';
import type { CloudSlidesCoordinator } from './slides.ts';

type Channel = RequestChannels['ok:slides:dispatch'];
type DeckRequest = Extract<Channel['args'][0], { kind: 'preview' | 'cloud-open' }>;
type FrameEvent = Parameters<typeof senderIsMainFrame>[0];
type Sender = FrameEvent['sender'] & {
  id: number;
  once(event: 'destroyed', listener: () => void): void;
};

type ShownDeck =
  | {
      readonly deck: CloudDeckBrain;
      readonly cloud: ShownCloudBrain;
      readonly identity: string;
    }
  | { readonly deck: DeviceBrainIdentity; readonly cloud: null; readonly identity: string };

interface PreviewViewing {
  readonly request: SlideRefusalEpisode;
  readonly ipc: SlideRefusalEpisode;
}

export function createCloudSlidesDispatch(deps: {
  shown(contentsId: number): WindowShownBrain | null;
  account(brainUrl: string): string | null;
  onReport(listener: () => void): () => void;
  preview: Pick<LocalCloudSlides, 'request' | 'releaseOwner'>;
  open: CloudSlidesCoordinator['open'];
}) {
  const senderViewings = new WeakMap<Sender, Map<string, PreviewViewing>>();
  const shownDeck = (contentsId: number): ShownDeck | null => {
    const shown = deps.shown(contentsId);
    if (shown === null) return null;
    if (shown.host === 'device')
      return {
        deck: shown.brain,
        cloud: null,
        identity: JSON.stringify([shown.brain.host, shown.brain.brainId]),
      };
    const { cloud } = shown;
    return {
      deck: cloudDeckBrain(cloudWindowSpecFor(cloud)),
      cloud,
      identity: JSON.stringify([
        cloud.brain.host,
        cloud.brain.server,
        cloud.brain.brainId,
        cloud.reportedAccountId,
      ]),
    };
  };
  const viewingOf = (sender: Sender, input: unknown) => {
    const command = SlidePreviewCommandSchema.safeParse(input);
    const viewings = senderViewings.get(sender);
    if (!command.success || viewings === undefined) return null;
    const id = command.data.operation === 'open' ? command.data.viewerId : command.data.leaseId;
    const viewing = viewings.get(id) ?? {
      request: slideRefusalEpisode(),
      ipc: slideRefusalEpisode(),
    };
    viewings.set(id, viewing);
    return {
      ...viewing,
      ends: command.data.operation === 'release',
      end: () => viewings.delete(id),
    };
  };
  return async (
    event: FrameEvent & { sender: Sender },
    request: DeckRequest,
  ): Promise<Channel['result']> => {
    if (!senderIsMainFrame(event)) {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:slides:dispatch',
        reason: 'invalid-path',
        handler: 'slidesPreview',
      });
      return request.kind === 'preview'
        ? {
            kind: 'preview',
            result: { ok: false, diagnostic: { code: 'access' }, retryable: false },
          }
        : { kind: 'open', ok: false, reason: 'invalid-path' };
    }
    const contentsId = event.sender.id;
    if (request.kind === 'preview') {
      const shown = shownDeck(contentsId);
      if (shown === null && request.command?.operation !== 'release') {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:slides:dispatch',
          reason: 'invalid-path',
          handler: 'slidesPreview',
        });
        return {
          kind: 'preview',
          result: { ok: false, diagnostic: { code: 'runtime' }, retryable: false },
        };
      }
      const owner = `renderer:${contentsId}`;
      if (shown !== null && !senderViewings.has(event.sender)) {
        const viewings = new Map<string, PreviewViewing>();
        senderViewings.set(event.sender, viewings);
        let reported: string | null = shown.identity;
        const release = () => {
          void deps.preview.releaseOwner(owner).catch((err: unknown) => {
            getLogger('cloud-slides').warn(
              { event: 'cloud.slides.owner.release.failed', err },
              'Local preview cleanup failed',
            );
          });
        };
        const stop = deps.onReport(() => {
          const next = shownDeck(contentsId)?.identity ?? null;
          if (reported === next) return;
          reported = next;
          viewings.clear();
          release();
        });
        event.sender.once('destroyed', () => {
          stop();
          release();
        });
      }
      const viewing = viewingOf(event.sender, request.command);
      const result = await deps.preview.request(shown?.deck ?? null, request.command, owner, {
        windowReport: shown?.cloud ?? null,
        refusals: viewing?.request,
      });
      if (viewing !== null && (result.ok || viewing.ends)) viewing.end();
      if (!result.ok && (viewing?.ipc.failed(result.diagnostic) ?? true))
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:slides:dispatch',
          reason: 'refused',
          handler: 'slidesPreview',
          details: { code: result.diagnostic.code, retryable: result.retryable },
        });
      return { kind: 'preview', result };
    }
    let reason: 'invalid-path' | 'load-failed' = 'invalid-path';
    let cause: SlideAccountRefusalCause | undefined;
    const shown = shownDeck(contentsId);
    if (shown?.deck.host === 'device')
      return deps.open(shown.deck, request.documentId, request.copy);
    if (shown?.cloud) {
      const spec = cloudWindowSpecFor(shown.cloud);
      let read: { readonly accountId: string | null } | SlidePreviewError;
      try {
        read = { accountId: deps.account(spec.projectUrl) };
      } catch (error) {
        if (!(error instanceof SlidePreviewError)) throw error;
        read = error;
      }
      if ('accountId' in read && read.accountId !== null && showsUnder(shown.cloud, read.accountId))
        return deps.open(shown.deck, request.documentId, request.copy);
      if (read instanceof SlidePreviewError && read.retryable) reason = 'load-failed';
      cause =
        read instanceof SlideAccountRefusal
          ? read.accountCause
          : read instanceof SlidePreviewError
            ? undefined
            : read.accountId === null
              ? 'no-account'
              : 'account-mismatch';
    }
    logIpcError({
      event: 'ipc.error',
      channel: 'ok:slides:dispatch',
      reason,
      handler: 'slidesOpen',
      ...(cause === undefined ? {} : { details: { cause } }),
    });
    return { kind: 'open', ok: false, reason };
  };
}
