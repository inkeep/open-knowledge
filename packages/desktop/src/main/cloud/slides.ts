import { randomBytes, randomUUID } from 'node:crypto';
import type { OkSlidesOpenResult } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import {
  type LocalSlidePreviewResult,
  type SlidePreviewCommand,
  SlidePreviewCommandSchema,
  type SlidePreviewCopy,
  SlidePreviewCopySchema,
  SlidePreviewError,
  type SlidePreviewSession,
  SlidePreviewSessionSchema,
  SlidePreviewStateSchema,
  slidePreviewFailure,
  slidePreviewStateError,
} from '@inkeep/openknowledge-core/slides-preview';
import type { BrowserWindow } from 'electron';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import { getLogger } from '../desktop-logger.ts';
import type { ShownBrains } from '../keepalive.ts';
import {
  containToDeckOrigin,
  SLIDEV_RENDERED_CHECK,
  waitForSlidevRenderer,
} from '../slides-window.ts';
import { type SlideDeckBrain, slideDeckLogFields } from './local-slides.ts';
import { type SlideRefusalEpisode, slideRefusalEpisode } from './slide-refusal-episode.ts';

interface DeckWindow {
  window: BrowserWindow;
  deck: SlideDeckBrain;
  documentId: string;
  viewerId: string;
  session?: SlidePreviewSession;
  origin?: string;
  runtimeId?: string;
  paused: boolean;
  closed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  copy: SlidePreviewCopy;
  failures: number;
  retrying?: boolean;
  refusal?: string;
  refusals: ViewingRefusals;
}
interface ViewingRefusals {
  readonly request: SlideRefusalEpisode;
  readonly presentation: SlideRefusalEpisode;
}
interface CloudSlidesOptions {
  createWindow(partition: string, title: string): BrowserWindow;
  preview(
    deck: SlideDeckBrain,
    command: SlidePreviewCommand,
    owner: string,
    refusals: SlideRefusalEpisode,
  ): Promise<LocalSlidePreviewResult>;
  deviceOrigin(brain: DeviceBrainIdentity): string | null;
}
const log = getLogger('cloud-slides');
const REFUSAL_PAGE_PREFIX = 'data:text/html;charset=utf-8,';
const IMAGE_RECHECK_MS = 2_000;

type BrainShownListener = Parameters<ShownBrains['onBrainShown']>[0];

function viewingRefusals(): ViewingRefusals {
  return { request: slideRefusalEpisode(), presentation: slideRefusalEpisode() };
}

export class CloudSlidesCoordinator implements ShownBrains {
  private readonly options: CloudSlidesOptions;
  private readonly windows = new Set<DeckWindow>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly shownListeners = new Set<BrainShownListener>();
  private stopping = false;

  constructor(options: CloudSlidesOptions) {
    this.options = options;
  }

  showing(brain: BrainIdentity): readonly number[] {
    if (brain.host !== 'device') return [];
    return [...this.windows]
      .filter(({ deck }) => deck.host === 'device' && deck.brainId === brain.brainId)
      .map((entry) => entry.window.id);
  }

  onBrainShown(listener: BrainShownListener): () => void {
    this.shownListeners.add(listener);
    return () => this.shownListeners.delete(listener);
  }

  private announce(deck: SlideDeckBrain, shown: boolean): void {
    if (deck.host !== 'device') return;
    const brain = { host: 'device', brainId: deck.brainId } as const;
    if (this.showing(brain).length !== (shown ? 1 : 0)) return;
    for (const listener of this.shownListeners) listener({ brain, shown });
  }

  private serverOrigin(deck: SlideDeckBrain): string | null {
    return deck.host === 'cloud' ? deck.origin : this.options.deviceOrigin(deck);
  }

  private async request(entry: DeckWindow, body: object): Promise<unknown> {
    const command = SlidePreviewCommandSchema.parse(body);
    const result = await this.options.preview(
      entry.deck,
      command,
      `presentation:${entry.window.id}`,
      entry.refusals.request,
    );
    if (!result.ok) throw new SlidePreviewError(result.diagnostic, result.retryable);
    if (result.kind === 'session') return result.session;
    if (result.kind === 'state') return result.state;
    return {};
  }

  private track(entry: DeckWindow, task: Promise<unknown>): void {
    this.pending.add(task);
    void task
      .finally(() => this.pending.delete(task))
      .catch((err: unknown) =>
        log.error(
          { event: 'cloud.slides.task.failed', err, ...slideDeckLogFields(entry.deck) },
          'Presentation task failed',
        ),
      );
  }

  private pause(entry: DeckWindow): void {
    if (entry.paused) return;
    entry.paused = true;
    clearTimeout(entry.timer);
    entry.refusal = undefined;
    entry.refusals = viewingRefusals();
    if (!entry.window.isDestroyed()) this.track(entry, entry.window.loadURL('about:blank'));
    const id = entry.viewerId;
    this.track(
      entry,
      this.request(entry, { operation: 'release', leaseId: id }).catch((err: unknown) => {
        log.warn(
          { event: 'cloud.slides.release.failed', err, ...slideDeckLogFields(entry.deck) },
          'Slide lease release failed; expiry bounds its lifetime',
        );
      }),
    );
    entry.session = undefined;
  }

  private async start(entry: DeckWindow): Promise<void> {
    entry.viewerId = randomBytes(24).toString('hex');
    entry.paused = false;
    const id = entry.viewerId;
    const session = SlidePreviewSessionSchema.parse(
      await this.request(entry, { operation: 'open', documentId: entry.documentId, viewerId: id }),
    );
    if (entry.closed || entry.paused || entry.viewerId !== id) {
      await this.request(entry, { operation: 'release', leaseId: id });
      return;
    }
    const url = new URL(session.previewUrl);
    if (
      url.origin === this.serverOrigin(entry.deck) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Invalid isolated deck URL');
    entry.session = session;
    entry.origin = url.origin;
    const state = SlidePreviewStateSchema.parse(
      await this.request(entry, { operation: 'state', leaseId: session.leaseId }),
    );
    entry.runtimeId = state.runtimeId;
    if (state.status !== 'ready') throw slidePreviewStateError(state);
    if (entry.refusals.presentation.succeeded())
      log.info(
        { event: 'cloud.slides.presentation.recovered', ...slideDeckLogFields(entry.deck) },
        'Presentation preview recovered',
      );
    entry.refusal = undefined;
    await entry.window.loadURL(url.href);
    const outcome = await waitForSlidevRenderer({
      probe: () => entry.window.webContents.executeJavaScript(SLIDEV_RENDERED_CHECK),
      isProcessAlive: () => !entry.closed && !entry.paused && !entry.window.isDestroyed(),
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    if (outcome.kind !== 'rendered') throw new Error('Slide renderer failed');
    if (entry.closed || entry.paused) return;
    entry.window.show();
    entry.window.setTitle(
      state.stale ? `${entry.copy.title} — ${entry.copy.offline}` : entry.copy.title,
    );
    entry.failures = 0;
    this.arm(entry);
  }

  private arm(entry: DeckWindow): void {
    clearTimeout(entry.timer);
    if (entry.closed || entry.paused || !entry.session || this.stopping) return;
    entry.timer = setTimeout(() => {
      const task = this.refresh(entry).catch((error: unknown) => {
        log.warn(
          { event: 'cloud.slides.renewal.failed', err: error, ...slideDeckLogFields(entry.deck) },
          'Slide preview renewal failed',
        );
        return this.failure(entry, error);
      });
      this.track(entry, task);
    }, entry.session.heartbeatMs);
  }

  private async refresh(entry: DeckWindow): Promise<void> {
    const session = entry.session;
    if (!session || entry.closed || entry.paused) return;
    const renewed = SlidePreviewSessionSchema.parse(
      await this.request(entry, { operation: 'renew', leaseId: session.leaseId }),
    );
    const state = SlidePreviewStateSchema.parse(
      await this.request(entry, { operation: 'state', leaseId: session.leaseId }),
    );
    if (entry.closed || entry.paused || entry.session !== session) return;
    if (state.status !== 'ready') throw slidePreviewStateError(state);
    if (
      renewed.previewUrl !== session.previewUrl ||
      (entry.runtimeId && entry.runtimeId !== state.runtimeId)
    ) {
      const current = new URL(entry.window.webContents.getURL());
      const next = new URL(renewed.previewUrl);
      if (current.origin === entry.origin && /^\/\d+$/.test(current.pathname))
        next.pathname = current.pathname;
      if (next.origin !== entry.origin) throw new Error('Deck origin changed');
      await entry.window.loadURL(next.href);
    }
    entry.runtimeId = state.runtimeId;
    entry.session = renewed;
    entry.window.setTitle(
      state.stale ? `${entry.copy.title} — ${entry.copy.offline}` : entry.copy.title,
    );
    this.arm(entry);
  }

  private async failure(entry: DeckWindow, error: unknown): Promise<void> {
    if (entry.closed || entry.paused || entry.window.isDestroyed()) return;
    const { diagnostic, retryable } = slidePreviewFailure(error);
    const imageChangeCanClear = diagnostic.clearedBy === 'image';
    if (!imageChangeCanClear) entry.failures += 1;
    const id = entry.viewerId;
    entry.session = undefined;
    entry.origin = undefined;
    this.track(entry, this.request(entry, { operation: 'release', leaseId: id }));
    const escapeHtml = (value: string) =>
      value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
    const location =
      diagnostic.line === undefined
        ? ''
        : entry.copy.location
            .replaceAll('{line}', String(diagnostic.line))
            .replaceAll('{column}', String(diagnostic.column ?? 1));
    const reason =
      diagnostic.code === 'toolchain' || diagnostic.code === 'outdated'
        ? (entry.copy[diagnostic.code] ?? entry.copy.unavailable)
        : entry.copy[diagnostic.code];
    const nextStep = diagnostic.code === 'outdated' ? entry.copy.outdatedRestart : undefined;
    const page = `<!doctype html><html lang="${escapeHtml(entry.copy.locale)}" dir="${entry.copy.direction}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(entry.copy.title)}</title><style>:root{color-scheme:${entry.copy.colorScheme}}body{font:16px system-ui;padding:40px;color:CanvasText;background:Canvas}code{font-size:14px;overflow-wrap:anywhere}</style><h1>${escapeHtml(entry.copy.title)}</h1><p>${escapeHtml(entry.copy.unavailable)}</p><p>${escapeHtml(reason)}${diagnostic.field ? ` — <bdi><code>${escapeHtml(diagnostic.field)}</code></bdi>` : ''}</p>${location ? `<code>${escapeHtml(location)}</code>` : ''}${nextStep ? `<p>${escapeHtml(nextStep)}</p>` : ''}<p><a href="https://ok-slidev-retry.invalid/">${escapeHtml(entry.copy.retry)}</a></p></html>`;
    const refusal = `${REFUSAL_PAGE_PREFIX}${encodeURIComponent(page)}`;
    const unchanged =
      entry.refusal === refusal &&
      entry.window.webContents.getURL().startsWith(REFUSAL_PAGE_PREFIX);
    if (entry.refusals.presentation.failed(diagnostic))
      log.warn(
        {
          event: 'cloud.slides.presentation.failed',
          err: error,
          diagnostic,
          ...slideDeckLogFields(entry.deck),
        },
        'Presentation preview failed',
      );
    if (!unchanged) {
      entry.refusal = refusal;
      await entry.window.loadURL(refusal);
    }
    if (entry.closed || entry.paused || entry.window.isDestroyed()) return;
    if (!unchanged || !imageChangeCanClear) entry.window.show();
    clearTimeout(entry.timer);
    if (imageChangeCanClear) {
      entry.timer = setTimeout(() => {
        if (entry.closed || entry.paused || this.stopping || entry.retrying) return;
        entry.retrying = true;
        this.track(
          entry,
          this.start(entry)
            .catch((error) => this.failure(entry, error))
            .finally(() => {
              entry.retrying = false;
            }),
        );
      }, IMAGE_RECHECK_MS);
      return;
    }
    if (!retryable || entry.failures > 3) return;
    entry.timer = setTimeout(
      () => {
        if (entry.closed || entry.paused || this.stopping) return;
        this.track(
          entry,
          this.start(entry).catch((error) => this.failure(entry, error)),
        );
      },
      5_000 * 2 ** (entry.failures - 1) * (0.8 + Math.random() * 0.2),
    );
  }

  async open(
    deck: SlideDeckBrain,
    documentId: string,
    copy: SlidePreviewCopy,
  ): Promise<OkSlidesOpenResult> {
    const viewerId = randomBytes(24).toString('hex');
    const command = { operation: 'open', documentId, viewerId };
    if (this.stopping || !SlidePreviewCommandSchema.safeParse(command).success)
      return { kind: 'open', ok: false, reason: 'invalid-path' };
    const validatedCopy = SlidePreviewCopySchema.safeParse(copy);
    if (!validatedCopy.success) return { kind: 'open', ok: false, reason: 'invalid-path' };
    const window = this.options.createWindow(
      `ok-cloud-slides-${randomUUID()}`,
      validatedCopy.data.title,
    );
    const entry: DeckWindow = {
      window,
      deck,
      documentId,
      viewerId,
      paused: false,
      closed: false,
      copy: validatedCopy.data,
      failures: 0,
      refusals: viewingRefusals(),
    };
    this.windows.add(entry);
    this.announce(deck, true);
    window.webContents.on('will-navigate', (event, url) => {
      if (url !== 'https://ok-slidev-retry.invalid/') return;
      event.preventDefault();
      if (
        entry.closed ||
        entry.paused ||
        this.stopping ||
        entry.session ||
        entry.retrying ||
        !window.webContents.getURL().startsWith(REFUSAL_PAGE_PREFIX)
      )
        return;
      clearTimeout(entry.timer);
      entry.failures = 0;
      entry.retrying = true;
      this.track(
        entry,
        this.start(entry)
          .catch((error) => this.failure(entry, error))
          .finally(() => {
            entry.retrying = false;
          }),
      );
    });
    containToDeckOrigin(window, () => entry.origin);
    const pause = () => this.pause(entry);
    window.on('hide', pause);
    window.on('minimize', pause);
    const resume = () => {
      if (!entry.paused || entry.closed || this.stopping) return;
      const task = this.start(entry).catch((error) => this.failure(entry, error));
      this.track(entry, task);
    };
    window.on('show', resume);
    window.on('restore', resume);
    window.once('closed', () => {
      entry.closed = true;
      this.pause(entry);
      this.windows.delete(entry);
      this.announce(entry.deck, false);
    });
    const task = this.start(entry).catch((error: unknown) => this.failure(entry, error));
    this.track(entry, task);
    await task;
    return entry.closed || entry.paused
      ? { kind: 'open', ok: false, reason: 'cancelled' }
      : { kind: 'open', ok: true };
  }

  async closeAll(): Promise<void> {
    this.stopping = true;
    for (const entry of this.windows) {
      this.pause(entry);
      if (!entry.window.isDestroyed()) entry.window.close();
    }
    await Promise.allSettled(this.pending);
  }
}
