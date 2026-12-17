import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const rig = vi.hoisted(() => ({ singleFile: false, commentsAvailable: false }));

vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => rig.singleFile }));
vi.mock('@/comments/provider', () => ({ useCommentsAvailable: () => rig.commentsAvailable }));
vi.mock('@/components/OutlinePanel', () => ({
  OutlinePanel: () => <div data-testid="outline-panel" />,
}));
vi.mock('@/components/LinksPanel', () => ({
  LinksPanel: () => <div data-testid="links-panel" />,
}));
vi.mock('@/components/TimelinePanel', () => ({
  TimelineContent: () => <div data-testid="timeline-panel" />,
}));

const { DocPanel } = await import('./DocPanel');

type Tab = 'outline' | 'links' | 'graph' | 'timeline' | 'comments';

function renderPanel(activeTab: Tab) {
  renderWithI18n(
    <DocPanel
      documentPath="notes"
      isSourceMode={false}
      activeTab={activeTab}
      onActiveTabChange={() => {}}
    />,
  );
}

afterEach(() => {
  cleanup();
  rig.singleFile = false;
  rig.commentsAvailable = false;
  __resetServerCapabilitiesStoreForTests();
});

describe('DocPanel tab gating', () => {
  test('brain mode renders the full tab strip', () => {
    rig.commentsAvailable = true;
    renderPanel('outline');
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Outline',
      'Links',
      'Graph',
      'Timeline',
      'Comments',
    ]);
    expect(screen.getByTestId('outline-panel')).toBeTruthy();
  });

  test('single-file mode keeps Outline and Comments', () => {
    rig.singleFile = true;
    rig.commentsAvailable = true;
    renderPanel('graph');
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Outline',
      'Comments',
    ]);
    expect(screen.getByTestId('outline-panel')).toBeTruthy();
  });

  test('a single-file window keeps only its own tabs even when the host serves the link graph', () => {
    rig.singleFile = true;
    rig.commentsAvailable = true;
    setAdvertisedServerCapabilities({ linkGraph: true });
    renderPanel('graph');
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    for (const name of [/links/i, /graph/i, /timeline/i])
      expect(screen.queryByRole('tab', { name })).toBeNull();
  });

  test('a host without the link graph keeps Comments when it serves comments', () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    rig.commentsAvailable = true;
    renderPanel('outline');
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Outline',
      'Timeline',
      'Comments',
    ]);
  });

  test('a host without the link graph hides Comments when it serves none', () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    renderPanel('comments');
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Outline',
      'Timeline',
    ]);
    expect(screen.getByTestId('outline-panel')).toBeTruthy();
  });

  test('a single-file window without comments shows its outline with no tab strip', () => {
    rig.singleFile = true;
    renderPanel('outline');
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.getByTestId('outline-panel')).toBeTruthy();
  });
});
