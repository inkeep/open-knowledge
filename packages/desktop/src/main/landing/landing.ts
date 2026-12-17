import { type CloudBrainAddress, cloudBrainAddressOf } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { WindowTarget, WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { HandedTarget } from '../app-windows/registry.ts';
import {
  type AppState,
  forgetBrainRecords,
  type PersistedWindowBounds,
  type SavedWindow,
  type SavedWindowTarget,
  setSavedWindows,
} from '../state-store.ts';
import { decideLanding, type LandingCandidate } from './landing-decision.ts';
import {
  isAtAddress,
  placementOfTarget,
  placementOfView,
  sameAddress,
  sameBrain,
  samePlacement,
  type WindowPlacement,
} from './targets.ts';

const RECOVERED_WINDOW_OFFSET = 28;

function besideSource(source: PersistedWindowBounds, steps: number): PersistedWindowBounds {
  return {
    ...source,
    x: source.x + steps * RECOVERED_WINDOW_OFFSET,
    y: source.y + steps * RECOVERED_WINDOW_OFFSET,
    isMaximized: false,
    isFullScreen: false,
  };
}

function wentElsewhere(reported: WindowPlacement): boolean {
  switch (reported.kind) {
    case 'home':
    case 'brain':
      return true;
    case 'elsewhere':
      return reported.settings === true || reported.shownAddress !== undefined;
  }
}

function displaysBrain(view: WindowView | undefined): boolean {
  return view?.kind === 'brain' || (view?.kind === 'other' && view.showsBrainAt !== undefined);
}

function showsAddress(
  placement: WindowPlacement | undefined,
  address: CloudBrainAddress | undefined,
): boolean {
  if (placement?.kind === 'elsewhere') return sameAddress(placement.shownAddress, address);
  return placement?.kind === 'brain' && isAtAddress(placement, address);
}

interface Heading {
  readonly placement: WindowPlacement;
  readonly since: WindowPlacement | undefined;
  readonly withNoTarget: boolean;
  readonly saved?: WindowPlacement;
  readonly delivery?: number;
  readonly page?: string;
  readonly refused?: true;
}

type HeadingChoice = Partial<Pick<Heading, 'placement' | 'saved' | 'delivery' | 'page'>>;

function waitsAtAddress(heading: Heading, reported: WindowPlacement | undefined): boolean {
  return reported?.kind === 'elsewhere' && isAtAddress(heading.placement, reported.brainAddress);
}

type BrainPlacement = Extract<WindowPlacement, { kind: 'brain' }>;

function namesItsAddress(placement: WindowPlacement): placement is BrainPlacement {
  return (
    placement.kind === 'brain' &&
    (placement.path !== undefined || placement.currentPath !== undefined)
  );
}

function withoutCurrentPath(placement: BrainPlacement): BrainPlacement {
  const { currentPath, ...shown } = placement;
  return currentPath === undefined ? placement : shown;
}

function windowDecidesWhereItEnds(target: WindowTarget): boolean {
  return target.kind === 'notice' && target.subject.kind === 'document';
}

function unchanged(since: WindowPlacement | undefined, now: WindowPlacement | undefined): boolean {
  return since === undefined || now === undefined ? since === now : samePlacement(since, now);
}

export interface WindowPlacementRequest {
  readonly bounds: PersistedWindowBounds | null;
}

export interface LandingWindows<Id> {
  mainWindows(): readonly Id[];
  openMain(target: WindowTarget | null, placement: WindowPlacementRequest): Id;
  handTarget(id: Id, target: WindowTarget, delivery: number): HandedTarget;
  bringToFront(id: Id): void;
  boundsOf(id: Id): PersistedWindowBounds | null;
}

export interface SavedLoneFile {
  readonly path: string;
  readonly bounds: PersistedWindowBounds | null;
}

export interface SavedNoteWindow {
  readonly brain: BrainIdentity;
  readonly path: DocumentPath;
  readonly bounds: PersistedWindowBounds | null;
}

export interface LandingOtherWindows {
  loneFiles(): readonly SavedLoneFile[];
  openLoneFile(path: string, placement: WindowPlacementRequest): Promise<void>;
  noteWindows(): readonly SavedNoteWindow[];
  restoreNoteWindows(notes: readonly SavedNoteWindow[]): void;
}

export interface LandingViews<Id> {
  window(
    id: Id,
  ): { readonly view: WindowView; readonly settled?: number; readonly page?: string } | undefined;
  windows(): readonly { readonly window: Id; readonly view: WindowView }[];
  onChange(listener: () => void): () => void;
}

export interface LandingState {
  read(): AppState;
  write(next: AppState): void;
}

export interface LandingCoreDeps<Id> {
  readonly windows: LandingWindows<Id>;
  readonly others: LandingOtherWindows;
  readonly views: LandingViews<Id>;
  readonly state: LandingState;
}

export interface LandingOptions<Id> {
  readonly beforeHanding?: (window: Id) => void;
  readonly opensNoWindow?: boolean;
}

export interface RestoreOptions {
  readonly cloudServer?: string | null;
  readonly fileExists: (path: string) => boolean;
}

export interface Restoring {
  readonly restored: number;
  readonly settled: Promise<void>;
}

export interface LandingCore<Id> {
  land(target: WindowTarget, options?: LandingOptions<Id>): void;
  landIn(id: Id, target: WindowTarget, options?: Pick<LandingOptions<Id>, 'opensNoWindow'>): void;
  openWindowAt(target: WindowTarget): Id;
  openNewWindow(): Id;
  handOver(id: Id, target: WindowTarget): HandedTarget;
  restoreSavedWindows(options: RestoreOptions): Restoring;
  saveWindows(): void;
  targetNotFollowed(id: Id, delivery: number): void;
  viewsChanged(): void;
  pageStarted(id: Id): void;
  forgetBrain(brain: BrainIdentity): void;
  windowClosed(id: Id): void;
  dispose(): void;
}

function savedTargetOfPlacement(placement: WindowPlacement): SavedWindowTarget | null {
  switch (placement.kind) {
    case 'brain':
      return {
        kind: 'brain',
        brain: placement.brain,
        ...(placement.path === undefined ? {} : { path: placement.path }),
        ...(placement.currentPath === undefined ? {} : { currentPath: placement.currentPath }),
      };
    case 'home':
      return { kind: 'home', place: placement.place };
    case 'elsewhere':
      return placement.place === null ? null : { kind: 'home', place: placement.place };
  }
}

function targetOfSaved(saved: SavedWindowTarget | null): WindowTarget | null {
  if (saved === null) return null;
  return saved.kind === 'brain'
    ? { kind: 'brain', brain: saved.brain }
    : { kind: 'home', place: saved.place };
}

function placementOfSaved(saved: SavedWindowTarget | null): WindowPlacement | undefined {
  return saved?.kind === 'brain' ? { ...saved, place: null } : undefined;
}

function matchedPlacementOfSaved(saved: SavedWindowTarget | null): WindowPlacement | undefined {
  if (saved?.kind !== 'brain') return undefined;
  const { currentPath, ...rest } = saved;
  return { ...rest, place: null, ...(currentPath === undefined ? {} : { path: currentPath }) };
}

function arrivedAt(heading: WindowPlacement, reported: WindowPlacement | undefined): boolean {
  if (reported === undefined) return false;
  switch (heading.kind) {
    case 'brain':
      return reported.kind === 'brain' && sameBrain(heading.brain, reported.brain);
    case 'home':
      return samePlacement(heading, reported);
    case 'elsewhere':
      if (heading.brainAddress === undefined) return samePlacement(heading, reported);
      return showsAddress(reported, heading.brainAddress);
  }
}

export function createLandingCore<Id>(deps: LandingCoreDeps<Id>): LandingCore<Id> {
  const dormant: SavedWindow[] = [];
  const headedFor = new Map<Id, Heading>();
  const knownAddresses = new Map<Id, BrainPlacement>();
  const displacedRestores = new Map<
    Id,
    {
      readonly saved: BrainPlacement;
      readonly address: CloudBrainAddress;
      readonly delivery?: number;
      readonly pageStarts: number;
    }
  >();
  const pageStarts = new Map<Id, number>();
  const pagesBeforeStart = new Map<Id, string | undefined>();
  let deliveries = 0;

  const withKnownAddress = (id: Id, placement: WindowPlacement): WindowPlacement => {
    if (placement.kind !== 'brain') return placement;
    const stored = knownAddresses.get(id);
    const known =
      stored !== undefined && sameBrain(stored.brain, placement.brain) ? stored : undefined;
    if (placement.path === undefined && placement.currentPath === undefined) {
      if (known === undefined) return placement;
      return {
        ...placement,
        ...(known.path === undefined ? {} : { path: known.path }),
        ...(known.currentPath === undefined ? {} : { currentPath: known.currentPath }),
        ...(known.aliases === undefined ? {} : { aliases: known.aliases }),
      };
    }
    const currentUnknown = placement.currentPath === undefined;
    const currentConfirmed = placement.currentPath === placement.path;
    const showsCurrentOnly = currentUnknown || currentConfirmed;
    const keepsFormer =
      known?.path !== undefined &&
      known.currentPath !== undefined &&
      known.path !== known.currentPath &&
      showsCurrentOnly &&
      known.currentPath === placement.path;
    const keepsCurrent =
      currentUnknown && known?.currentPath !== undefined && known.path === placement.path;
    const renamed: BrainPlacement = keepsFormer
      ? { ...placement, path: known.path, currentPath: known.currentPath }
      : keepsCurrent
        ? { ...placement, currentPath: known.currentPath }
        : currentConfirmed
          ? withoutCurrentPath(placement)
          : placement;
    const kept: BrainPlacement =
      known?.aliases !== undefined && known.path === renamed.path
        ? { ...renamed, aliases: known.aliases }
        : renamed;
    knownAddresses.set(id, kept);
    return kept;
  };

  const reportedPlacement = (id: Id): WindowPlacement | undefined => {
    const reported = deps.views.window(id)?.view;
    return reported === undefined ? undefined : placementOfView(reported);
  };

  const headTo = (
    id: Id,
    target: WindowTarget | null,
    { placement = placementOfTarget(target), saved, delivery, page }: HeadingChoice = {},
  ): void => {
    headedFor.set(id, {
      placement,
      since: reportedPlacement(id),
      withNoTarget: target === null,
      ...(saved === undefined ? {} : { saved }),
      ...(delivery === undefined ? {} : { delivery }),
      ...(page === undefined ? {} : { page }),
    });
  };

  const fromHeadingPage = (id: Id, heading: Heading): boolean =>
    heading.page === undefined || deps.views.window(id)?.page === heading.page;

  const reportedBefore = (id: Id, heading: Heading): boolean => {
    if (heading.delivery === undefined || !fromHeadingPage(id, heading)) return false;
    return (deps.views.window(id)?.settled ?? 0) < heading.delivery;
  };

  const settledHere = (id: Id, heading: Heading): boolean =>
    heading.delivery !== undefined && fromHeadingPage(id, heading) && !reportedBefore(id, heading);

  const followedAlias = (
    id: Id,
    heading: Heading,
    reported: WindowPlacement | undefined,
  ): BrainPlacement | undefined => {
    const address =
      heading.placement.kind === 'elsewhere' ? heading.placement.brainAddress : undefined;
    if (
      address === undefined ||
      heading.refused === true ||
      reported?.kind !== 'brain' ||
      reported.path === undefined ||
      !settledHere(id, heading) ||
      isAtAddress(reported, address)
    )
      return undefined;
    const known = withKnownAddress(id, reported);
    if (known.kind !== 'brain') return undefined;
    return { ...known, aliases: [...(known.aliases ?? []), address.path] };
  };

  const headingOf = (id: Id): Heading | undefined => {
    const heading = headedFor.get(id);
    if (heading === undefined) return undefined;
    const reported = reportedPlacement(id);
    if (
      (fromHeadingPage(id, heading) &&
        unchanged(heading.since, reported) &&
        !settledHere(id, heading)) ||
      waitsAtAddress(heading, reported)
    )
      return heading;
    if (reportedBefore(id, heading) && !arrivedAt(heading.placement, reported)) return heading;
    const addressed = heading.saved ?? heading.placement;
    const alias = followedAlias(id, heading, reported);
    if (alias !== undefined) knownAddresses.set(id, alias);
    else if (namesItsAddress(addressed)) knownAddresses.set(id, addressed);
    headedFor.delete(id);
    return undefined;
  };

  const placementOf = (id: Id): WindowPlacement =>
    withKnownAddress(
      id,
      headingOf(id)?.placement ?? reportedPlacement(id) ?? placementOfTarget(null),
    );

  const savedPlacementOf = (id: Id): WindowPlacement => headingOf(id)?.saved ?? placementOf(id);

  const savedTargetsOf = (id: Id): readonly (SavedWindowTarget | null)[] => {
    const target = savedTargetOfPlacement(savedPlacementOf(id));
    const displaced = displacedRestores.get(id);
    if (displaced === undefined) return [target];
    const owed = savedTargetOfPlacement(displaced.saved);
    const reported = reportedPlacement(id);
    if (reported?.kind === 'brain' && !sameBrain(reported.brain, displaced.saved.brain))
      return [savedTargetOfPlacement(reported), owed];
    return target?.kind === 'brain' && sameBrain(target.brain, displaced.saved.brain)
      ? [target]
      : [owed];
  };

  const open = (
    target: WindowTarget | null,
    bounds: PersistedWindowBounds | null,
    placement?: WindowPlacement,
    saved?: WindowPlacement,
  ): Id => {
    const id = deps.windows.openMain(target, { bounds });
    headTo(id, target, saved === undefined ? { placement } : { placement, saved });
    return id;
  };

  const restoreDisplaced = (): void => {
    for (const [id, restore] of displacedRestores) {
      const { saved, address, delivery } = restore;
      const reported = reportedPlacement(id);
      if (reported === undefined) continue;
      const view = deps.views.window(id);
      const reloaded = (pageStarts.get(id) ?? 0) !== restore.pageStarts;
      if (reloaded && view?.page === pagesBeforeStart.get(id)) continue;
      if (delivery !== undefined && !reloaded && (view?.settled ?? 0) < delivery) continue;
      const atLink = showsAddress(reported, address);
      if (!atLink && !wentElsewhere(reported)) continue;
      displacedRestores.delete(id);
      const showsAnother =
        atLink && (reported.kind !== 'brain' || !sameBrain(reported.brain, saved.brain));
      if (showsAnother) open({ kind: 'brain', brain: saved.brain }, null);
    }
  };

  const stopWatchingReports = deps.views.onChange(() => {
    for (const id of headedFor.keys()) placementOf(id);
    restoreDisplaced();
  });

  const alreadyAt = (id: Id, target: WindowTarget): boolean => {
    const wanted = placementOfTarget(target);
    const current = placementOf(id);
    return (
      wanted.kind === 'brain' && current.kind === 'brain' && sameBrain(wanted.brain, current.brain)
    );
  };

  const shows = (placement: WindowPlacement | undefined, target: WindowTarget): boolean => {
    if (target.kind === 'cloud-page') return showsAddress(placement, cloudBrainAddressOf(target));
    if (placement?.kind !== 'brain') return false;
    const wanted = placementOfTarget(target);
    return wanted.kind === 'brain' && sameBrain(wanted.brain, placement.brain);
  };

  const mainWindowsMostRecentFirst = (): Id[] => {
    const registered = new Set(deps.windows.mainWindows());
    const reported = deps.views
      .windows()
      .map(({ window }) => window)
      .filter((id) => registered.has(id));
    const reportedSet = new Set(reported);
    const unreported = [...registered].filter((id) => !reportedSet.has(id)).reverse();
    return [...reported, ...unreported];
  };

  const startingWithNoTarget = (id: Id): boolean =>
    headedFor.get(id)?.withNoTarget === true && reportedPlacement(id) === undefined;

  const candidates = (): LandingCandidate<Id>[] =>
    mainWindowsMostRecentFirst().map((window) => ({
      window,
      placement: placementOf(window),
      confirmed: headingOf(window) === undefined,
      startingWithNoTarget: startingWithNoTarget(window),
      displaysBrain: displaysBrain(deps.views.window(window)?.view),
      reported: reportedPlacement(window),
    }));

  const handOver = (id: Id, target: WindowTarget): HandedTarget => {
    const reported = reportedPlacement(id);
    const displays = displaysBrain(deps.views.window(id)?.view);
    const shownNow =
      displays &&
      shows(reported === undefined ? undefined : withKnownAddress(id, reported), target);
    const stays = shows(placementOf(id), target);
    const saved = savedPlacementOf(id);
    const restoring = headedFor.get(id)?.saved;
    deliveries += 1;
    const delivery = deliveries;
    const handed = deps.windows.handTarget(id, target, delivery);
    if (handed === 'gone') return handed;
    const linkAddress = target.kind === 'cloud-page' ? cloudBrainAddressOf(target) : undefined;
    const armed = displacedRestores.get(id);
    const pageNow = deps.views.window(id)?.page;
    const oweRestore = (saved: BrainPlacement, address: CloudBrainAddress) =>
      displacedRestores.set(id, {
        saved,
        address,
        pageStarts: pageStarts.get(id) ?? 0,
        ...(handed === 'event' ? { delivery } : {}),
      });
    if (linkAddress !== undefined && armed !== undefined && handed === 'event')
      oweRestore(armed.saved, linkAddress);
    else if (linkAddress !== undefined && reported === undefined && restoring?.kind === 'brain')
      oweRestore(restoring, linkAddress);
    const endsWhereTheWindowDecides =
      handed === 'event' && windowDecidesWhereItEnds(target) && reported !== undefined;
    if (shownNow || endsWhereTheWindowDecides) {
      headedFor.delete(id);
      return handed;
    }
    const numbered =
      handed === 'event' ? { delivery, ...(pageNow === undefined ? {} : { page: pageNow }) } : {};
    const heading = headedFor.get(id);
    if (stays && heading !== undefined) {
      if (handed === 'event') headedFor.set(id, { ...heading, ...numbered });
      return handed;
    }
    const keepsPlace = target.kind === 'cloud-page' && saved.kind !== 'elsewhere';
    headTo(id, target, keepsPlace ? { saved, ...numbered } : numbered);
    return handed;
  };

  const openFor = (target: WindowTarget, options: LandingOptions<Id>): void => {
    if (options.opensNoWindow === true) return;
    const opened = open(target, null);
    options.beforeHanding?.(opened);
  };

  const land = (requested: WindowTarget, options: LandingOptions<Id> = {}): void => {
    const target: WindowTarget =
      requested.kind === 'brain' && requested.reopenAfterMove
        ? {
            kind: 'brain',
            brain: requested.brain,
            ...(requested.destination && { destination: requested.destination }),
          }
        : requested;
    const decision = decideLanding(target, candidates());
    switch (decision.kind) {
      case 'reuse': {
        if (!alreadyAt(decision.window, target)) options.beforeHanding?.(decision.window);
        if (handOver(decision.window, target) === 'gone') {
          openFor(target, options);
          return;
        }
        deps.windows.bringToFront(decision.window);
        return;
      }
      case 'focus':
        deps.windows.bringToFront(decision.window);
        return;
      case 'open':
        openFor(target, options);
        return;
    }
  };

  return {
    land,

    landIn(id, target, options) {
      if (handOver(id, target) === 'gone') {
        land(target, options);
        return;
      }
      deps.windows.bringToFront(id);
    },

    openWindowAt(target) {
      return open(target, null);
    },

    openNewWindow() {
      return open(null, null);
    },

    handOver,

    restoreSavedWindows(options) {
      const state = deps.state.read();
      const savedWindows = (state.savedWindows ?? []).filter((window) => {
        if (window.kind === 'lone-file') return options.fileExists(window.path);
        const target = window.kind === 'note' ? window : window.target;
        if (target === null || options.cloudServer === undefined) return true;
        const place = target.kind === 'home' ? target.place : target.brain;
        if (place.host === 'device') return true;
        const server = 'account' in place ? place.account.server : place.server;
        if (server === options.cloudServer) return true;
        dormant.push(window);
        return false;
      });
      if (state.savedWindows !== null)
        deps.state.write(setSavedWindows(state, dormant.length > 0 ? dormant : null));
      const notes: SavedNoteWindow[] = [];
      const loneFilesOpening: Promise<void>[] = [];
      let mostRecentMain: Id | undefined;
      for (const window of [...savedWindows].reverse()) {
        switch (window.kind) {
          case 'main':
            mostRecentMain = open(
              targetOfSaved(window.target),
              window.bounds,
              matchedPlacementOfSaved(window.target),
              placementOfSaved(window.target),
            );
            break;
          case 'lone-file':
            loneFilesOpening.push(deps.others.openLoneFile(window.path, { bounds: window.bounds }));
            break;
          case 'note':
            notes.unshift({ brain: window.brain, path: window.path, bounds: window.bounds });
            break;
        }
      }
      if (notes.length > 0) deps.others.restoreNoteWindows(notes);
      if (mostRecentMain !== undefined) deps.windows.bringToFront(mostRecentMain);
      return {
        restored: savedWindows.length,
        settled: Promise.allSettled(loneFilesOpening).then(() => undefined),
      };
    },

    targetNotFollowed(id, delivery) {
      const heading = headedFor.get(id);
      if (heading?.delivery !== delivery) return;
      if (reportedPlacement(id) === undefined) headedFor.set(id, { ...heading, refused: true });
      else headedFor.delete(id);
    },

    pageStarted(id) {
      pageStarts.set(id, (pageStarts.get(id) ?? 0) + 1);
      pagesBeforeStart.set(id, deps.views.window(id)?.page);
    },

    viewsChanged() {
      for (const id of headedFor.keys()) placementOf(id);
    },

    saveWindows() {
      const windows: SavedWindow[] = [
        ...mainWindowsMostRecentFirst().flatMap((id) => {
          const bounds = deps.windows.boundsOf(id);
          return savedTargetsOf(id).map(
            (target, extra): SavedWindow => ({
              kind: 'main',
              target,
              bounds: bounds === null || extra === 0 ? bounds : besideSource(bounds, extra),
            }),
          );
        }),
        ...deps.others
          .loneFiles()
          .map(
            (file): SavedWindow => ({ kind: 'lone-file', path: file.path, bounds: file.bounds }),
          ),
        ...deps.others.noteWindows().map(
          (note): SavedWindow => ({
            kind: 'note',
            brain: note.brain,
            path: note.path,
            bounds: note.bounds,
          }),
        ),
      ];
      deps.state.write(setSavedWindows(deps.state.read(), [...windows, ...dormant]));
    },

    forgetBrain(brain) {
      deps.state.write(forgetBrainRecords(deps.state.read(), brain));
    },

    windowClosed(id) {
      headedFor.delete(id);
      knownAddresses.delete(id);
      displacedRestores.delete(id);
      pageStarts.delete(id);
      pagesBeforeStart.delete(id);
    },

    dispose() {
      stopWatchingReports();
    },
  };
}
