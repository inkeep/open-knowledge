import type { AnyRouter, HistoryState, ParsedLocation } from '@tanstack/react-router';
import { redirect, useRouterState } from '@tanstack/react-router';
import { brainSettingsHref, brainSettingsSearch } from '@/lib/brain-settings-address';
import {
  brainSettingsSectionOrLanding,
  localBrainSettingsSectionOrLanding,
} from './settings-sections';
import { leavesBrain } from './shell-paths';

function addressOf(location: Pick<ParsedLocation, 'pathname' | 'searchStr' | 'hash'>) {
  return {
    pathname: location.pathname,
    search: location.searchStr,
    hash: location.hash === '' ? '' : `#${location.hash}`,
  };
}

export function useRequestedBrainSettings(brainPath: string): string | null {
  return useRouterState({
    select: (state) =>
      leavesBrain(state.location.pathname, brainPath)
        ? null
        : (brainSettingsSearch(state.location.search).settings ?? null),
  });
}

export function useBrainSettingsSectionHref(): (sectionId: string) => string {
  const address = useRouterState({ select: (state) => addressOf(state.location) });
  return (sectionId) => brainSettingsHref(address, sectionId);
}

function shownSettings(router: AnyRouter): boolean {
  return brainSettingsSearch(router.state.location.search).settings !== undefined;
}

export function openBrainSettingsSection(router: AnyRouter, section: string): Promise<void> {
  const alreadyOpen = shownSettings(router);
  return router.navigate({
    href: brainSettingsHref(addressOf(router.state.location), section),
    replace: alreadyOpen,
    state: (shown: HistoryState) => ({
      ...shown,
      brainSettingsOpenedHere: alreadyOpen ? shown.brainSettingsOpenedHere === true : true,
    }),
  });
}

export function replaceBrainSettingsSection(router: AnyRouter, section: string): Promise<void> {
  return router.navigate({
    href: brainSettingsHref(addressOf(router.state.location), section),
    replace: true,
    state: (shown: HistoryState) => shown,
  });
}

export function dismissBrainSettings(router: AnyRouter): Promise<void> {
  if (!shownSettings(router)) return Promise.resolve();
  return router.navigate({
    href: brainSettingsHref(addressOf(router.state.location), null),
    replace: true,
    state: (shown: HistoryState) => ({ ...shown, brainSettingsOpenedHere: false }),
  });
}

export function closeBrainSettings(router: AnyRouter, brainPath: string): void {
  if (leavesBrain(router.history.location.pathname, brainPath) || !shownSettings(router)) return;
  if (
    router.history.location.state.brainSettingsOpenedHere === true &&
    router.history.canGoBack()
  ) {
    router.history.back();
    return;
  }
  void dismissBrainSettings(router);
}

export function redirectOldBrainSettingsAddress(params: {
  readonly workspace: string;
  readonly brain: string;
  readonly _splat?: string;
}): never {
  throw redirect({
    to: '/$workspace/$brain/',
    params: { workspace: params.workspace, brain: params.brain },
    search: { settings: brainSettingsSectionOrLanding(params._splat) },
    replace: true,
  });
}

export function redirectOldLocalBrainSettingsAddress(params: {
  readonly brainId: string;
  readonly _splat?: string;
}): never {
  throw redirect({
    to: '/this-device/$brainId/',
    params: { brainId: params.brainId },
    search: { settings: localBrainSettingsSectionOrLanding(params._splat) },
    replace: true,
  });
}
