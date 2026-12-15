import { toWikiLinkSlug } from '@inkeep/openknowledge-core';
import { type BrainIdentity, brainIdOnWire } from '@inkeep/openknowledge-core/names';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core/schemas/cc1';
import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { act } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { computeLinkResolutionAttrs } from '@/editor/extensions/link-resolution';
import { getWikiLinkResolutionState } from '@/editor/extensions/wiki-link';
import {
  isLinkValidationVisible,
  resetLinkValidationPolicyForTest,
} from '@/editor/link-validation-policy';
import { buildPagesBySlugIndex, type PageListCacheSnapshot } from '@/editor/page-list-cache';
import { invalidateChannelResources } from '@/lib/data/resource';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  cloudBrainIdentity,
  deviceBrainIdentity,
  fakeSettingsPlace,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { brainSettingsKey } from '@/settings/root/brain-settings';
import { type SettingReadState, useSetting } from '@/settings/root/use-setting';
import { LinkValidationVisibility } from './LinkValidationVisibility';

const DOCS_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const CLOUD_DOCS: BrainIdentity = cloudBrainIdentity(DOCS_ID);
const FOLDER: BrainIdentity = deviceBrainIdentity('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
const BRAINS = [
  ['a Cloud brain', CLOUD_DOCS],
  ['a folder brain', FOLDER],
] as const;

const LINKS = 'validation.links';

afterEach(() => {
  resetLinkValidationPolicyForTest();
});

function RenderedReadStatus() {
  const { state, readFailed } = useSetting(LINKS);
  return <output data-testid="rendered-read-status" data-state={state} data-failed={readFailed} />;
}

function renderedReadStatus() {
  return document.querySelector('[data-testid="rendered-read-status"]');
}

function linkMarksSection() {
  return (
    <>
      <LinkValidationVisibility />
      <RenderedReadStatus />
    </>
  );
}

function mountLinkMarks(brain: BrainIdentity, stored: StoredValues) {
  return mountSettingsSection(linkMarksSection, {
    workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      { brainId: DOCS_ID, workspaceId: 'ws_acme', name: 'Docs', alias: 'docs', role: 'editor' },
    ],
    brainSettings: { [brainIdOnWire(brain)]: { stored } },
    brain,
  });
}

function reads(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'brains.settings.get');
}

async function readSettled(
  h: ReturnType<typeof mountLinkMarks>,
  brain: BrainIdentity,
  count: number,
  state: SettingReadState,
): Promise<void> {
  await vi.waitFor(() => expect(reads(h.fake)).toHaveLength(count));
  await vi.waitFor(() =>
    expect(h.queries.isFetching({ queryKey: brainSettingsKey(fakeSettingsPlace(brain)) })).toBe(0),
  );
  await vi.waitFor(() => expect(renderedReadStatus()).toHaveAttribute('data-state', state));
}

const LONE_PAGE = 'loose';

function loneFileWindow(): PageListCacheSnapshot {
  const pages = new Set([LONE_PAGE]);
  return {
    pages,
    folderPaths: new Set(),
    assetPaths: new Set(),
    filePaths: new Set(),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
  };
}

function siblingLinkMarks(cache: PageListCacheSnapshot) {
  return {
    markdown: computeLinkResolutionAttrs(
      { id: 'm1', markType: 'link', attrs: { href: 'sibling.md' }, from: 0, to: 5 },
      cache,
      LONE_PAGE,
    ),
    wiki: getWikiLinkResolutionState('sibling', null, cache),
  };
}

describe('before the brain’s level is read', () => {
  test.each(BRAINS)(
    'on %s at off, links to pages the window does not list are never marked broken while the first read is in flight',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, { [LINKS]: 'off' });
      const held = h.fake.hold('brains.settings.get');
      await held.reached;
      expect(reads(h.fake)).toHaveLength(1);
      expect(h.queries.getQueryData(brainSettingsKey(fakeSettingsPlace(brain)))).toBeUndefined();
      expect(renderedReadStatus()).toHaveAttribute('data-state', 'loading');

      expect(siblingLinkMarks(loneFileWindow())).toEqual({ markdown: null, wiki: null });

      held.release();
      await readSettled(h, brain, 1, 'current');
      expect(siblingLinkMarks(loneFileWindow())).toEqual({ markdown: null, wiki: null });
    },
  );

  test('in a window with no brain to read, links to pages the window does not list are never marked broken', () => {
    const h = mountSettingsSection(linkMarksSection);
    expect(renderedReadStatus()).toHaveAttribute('data-state', 'not-served');
    expect(h.queries.getQueryState(['ok-brain-settings'])?.fetchStatus).toBe('idle');
    expect(reads(h.fake)).toHaveLength(0);

    expect(siblingLinkMarks(loneFileWindow())).toEqual({ markdown: null, wiki: null });
  });

  test.each(BRAINS)(
    'on %s at on, links to pages the window does not list are marked broken once the read answers',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, { [LINKS]: 'on' });
      await readSettled(h, brain, 1, 'current');

      expect(siblingLinkMarks(loneFileWindow())).toEqual({
        markdown: { 'data-resolution-state': 'unresolved' },
        wiki: 'unresolved',
      });
    },
  );

  test.each(BRAINS)(
    'on %s, a first read that is refused leaves links to pages the window does not list marked broken at the default level',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, {});
      h.fake.failEvery('brains.settings.get', { status: 403 });
      await readSettled(h, brain, 1, 'refused');

      expect(siblingLinkMarks(loneFileWindow())).toEqual({
        markdown: { 'data-resolution-state': 'unresolved' },
        wiki: 'unresolved',
      });
    },
  );

  test.each(BRAINS)(
    'on %s, after a refused first read, links to pages the window does not list stay marked broken while the read is retried',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, {});
      h.fake.failEvery('brains.settings.get', { status: 403 });
      await readSettled(h, brain, 1, 'refused');
      expect(renderedReadStatus()).toHaveAttribute('data-failed', 'true');

      const held = h.fake.hold('brains.settings.get');
      act(() => invalidateChannelResources(['settings']));
      await held.reached;
      expect(reads(h.fake)).toHaveLength(2);
      await vi.waitFor(() => expect(renderedReadStatus()).toHaveAttribute('data-failed', 'false'));
      expect(renderedReadStatus()).toHaveAttribute('data-state', 'refused');

      expect(siblingLinkMarks(loneFileWindow())).toEqual({
        markdown: { 'data-resolution-state': 'unresolved' },
        wiki: 'unresolved',
      });

      held.release();
      await readSettled(h, brain, 2, 'refused');
      await vi.waitFor(() => expect(renderedReadStatus()).toHaveAttribute('data-failed', 'true'));
      expect(siblingLinkMarks(loneFileWindow())).toEqual({
        markdown: { 'data-resolution-state': 'unresolved' },
        wiki: 'unresolved',
      });
    },
  );
});

describe('broken-link marks follow the brain’s level, read by its name', () => {
  for (const [kind, brain] of BRAINS) {
    test.each([
      ['off', 'on', true],
      ['on', 'off', false],
    ] as const)(
      `on ${kind}, a settings signal takes the level from %s to %s`,
      async (before, after, visible) => {
        const h = mountLinkMarks(brain, { [LINKS]: before });
        await readSettled(h, brain, 1, 'current');
        await vi.waitFor(() => expect(isLinkValidationVisible()).toBe(!visible));

        h.fake.changeBrainSettings(brainIdOnWire(brain), { set: { [LINKS]: after } });
        act(() => invalidateChannelResources(['settings']));
        await readSettled(h, brain, 2, 'current');
        await vi.waitFor(() => expect(isLinkValidationVisible()).toBe(visible));
      },
    );
  }

  test.each(BRAINS)(
    'on %s, a level reset to the default shows the marks again',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, { [LINKS]: 'off' });
      await readSettled(h, brain, 1, 'current');
      await vi.waitFor(() => expect(isLinkValidationVisible()).toBe(false));

      h.fake.changeBrainSettings(brainIdOnWire(brain), { reset: [LINKS] });
      act(() => invalidateChannelResources(['settings']));
      await readSettled(h, brain, 2, 'current');
      await vi.waitFor(() => expect(isLinkValidationVisible()).toBe(true));
    },
  );

  test.each(BRAINS)(
    'on %s at off, a read that answers after a refused first read hides the marks',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, { [LINKS]: 'off' });
      h.fake.failNext('brains.settings.get', { status: 403 });
      await readSettled(h, brain, 1, 'refused');
      expect(isLinkValidationVisible()).toBe(true);

      act(() => invalidateChannelResources(['settings']));
      await readSettled(h, brain, 2, 'current');
      expect(
        h.queries.getQueryState(brainSettingsKey(fakeSettingsPlace(brain)))?.errorUpdateCount,
      ).toBe(1);

      expect(siblingLinkMarks(loneFileWindow())).toEqual({ markdown: null, wiki: null });
    },
  );

  test.each(BRAINS)(
    'on %s at off, a refresh that is refused keeps the marks hidden',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, { [LINKS]: 'off' });
      await readSettled(h, brain, 1, 'current');
      expect(isLinkValidationVisible()).toBe(false);

      h.fake.failNext('brains.settings.get', { status: 403 });
      act(() => invalidateChannelResources(['settings']));
      await readSettled(h, brain, 2, 'last-known');
      expect(h.queries.getQueryData(brainSettingsKey(fakeSettingsPlace(brain)))).toBeDefined();

      expect(siblingLinkMarks(loneFileWindow())).toEqual({ markdown: null, wiki: null });
    },
  );

  test.each(BRAINS)(
    'on %s, a window whose connection returns catches up to a level changed while it was away',
    async (_kind, brain) => {
      const h = mountLinkMarks(brain, { [LINKS]: 'on' });
      await readSettled(h, brain, 1, 'current');
      await vi.waitFor(() => expect(isLinkValidationVisible()).toBe(true));

      h.fake.changeBrainSettings(brainIdOnWire(brain), { set: { [LINKS]: 'off' } });
      act(() => invalidateChannelResources(DerivedViewChannelSchema.options));
      await readSettled(h, brain, 2, 'current');
      await vi.waitFor(() => expect(isLinkValidationVisible()).toBe(false));
    },
  );
});
