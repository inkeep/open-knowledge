import type { LanguagePreference } from '@inkeep/open-knowledge-core/i18n/locales';
import { cleanup, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import type { OkDesktopBridge, OkV1UpgradeSnapshot } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { applyV1UpgradeSnapshot, resetV1UpgradeStoreForTests } from '@/lib/v1-upgrade-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';
import { NavigatorApp } from './NavigatorApp';

vi.mock('@/hooks/use-theme-bridge', () => ({ useThemeBridge: () => {} }));
vi.mock('./CreateProjectDialog', () => ({ CreateProjectDialog: () => null }));
vi.mock('./CloneDialog', () => ({ CloneDialog: () => null }));
vi.mock('./AuthModal', () => ({ AuthModal: () => null }));
vi.mock('./ConsentDialog', () => ({ ConsentDialog: () => null }));
vi.mock('./McpConsentDialog', () => ({ McpConsentDialog: () => null }));
vi.mock('./ShareReceiveDialog', () => ({ ShareReceiveDialog: () => null }));
vi.mock('@/lib/share/clone-controller', () => ({ createCloneController: () => ({}) }));
vi.mock('@/lib/transports/auth-query-transport', () => ({ ipcAuthQueryTransport: () => ({}) }));
vi.mock('@/lib/transports/auth-transport', () => ({ ipcAuthTransport: () => ({}) }));
vi.mock('@/lib/transports/clone-transport', () => ({ ipcCloneTransport: () => ({}) }));

function makeSnapshot(overrides: Partial<OkV1UpgradeSnapshot> = {}): OkV1UpgradeSnapshot {
  return {
    availableVersion: '1.0.0',
    proactiveAllowed: true,
    toastDismissed: false,
    canInstallInApp: true,
    autoInstallOnAppQuit: true,
    phase: 'idle',
    progressPercent: null,
    errorCode: null,
    hasGitProjects: false,
    manualDownloadUrl: 'https://openknowledge.com/download',
    migrationGuideUrl: 'https://openknowledge.ai/updates/v1-guide',
    releaseNotesUrl: 'https://openknowledge.ai/updates/v1-notes',
    ...overrides,
  };
}

const RECENT_PROJECTS = [
  { name: 'team-handbook', path: '/Users/sam/Documents/team-handbook' },
  { name: 'product-specs', path: '/Users/sam/code/product-specs' },
  { name: 'research-notes', path: '/Users/sam/research-notes' },
  { name: 'engineering-wiki', path: '/Users/sam/code/engineering-wiki' },
  { name: 'customer-interviews', path: '/Users/sam/Documents/customer-interviews' },
  { name: 'design-system-docs', path: '/Users/sam/code/design-system-docs' },
  { name: 'onboarding', path: '/Users/sam/onboarding' },
  { name: 'meeting-notes-2026', path: '/Users/sam/Documents/meeting-notes-2026' },
];

function installDesktopBridge({
  recentCount = 0,
  languagePreference,
}: {
  readonly recentCount?: number;
  readonly languagePreference?: LanguagePreference;
} = {}) {
  const recents = RECENT_PROJECTS.slice(0, recentCount);
  const bridge = {
    appVersion: '0.21.0',
    platform: 'darwin',
    onRecentRemovedMissing: () => () => {},
    config: {
      collabUrl: '',
      apiOrigin: '',
      projectPath: '',
      projectName: 'Project Navigator',
      mode: 'navigator',
      languagePreference,
    },
    integrations: {
      status: async () => ({
        available: false,
        editors: [],
        path: { shellDetected: false, rcFilesToTouch: [], installed: false },
        skills: [],
        detectedEditorIds: [],
      }),
    },
    project: {
      listRecent: async () => recents,
      readHeadBranch: async () => ({ currentBranch: 'main' }),
    },
    shell: { openExternal: async () => {} },
    update: {
      dismissV1Toast: async () => {},
      optInV1Upgrade: async () => ({ ok: true }),
      relaunchNow: async () => {},
    },
    state: { query: async () => ({ channel: 'latest' as const, schemaIncompatibility: null }) },
  } as unknown as OkDesktopBridge;
  Object.defineProperty(window, 'okDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  return { bridge, recents };
}

async function resizeWindowTo(width: number, height: number) {
  await page.viewport(width, height);
  await expect.poll(() => [window.innerWidth, window.innerHeight]).toEqual([width, height]);
}

async function showProjectsWindow({
  recentCount,
  languagePreference,
}: {
  readonly recentCount: number;
  readonly languagePreference?: LanguagePreference;
}) {
  const { bridge, recents } = installDesktopBridge({ recentCount, languagePreference });
  renderWithI18n(
    <TooltipProvider>
      <NavigatorApp bridge={bridge} />
    </TooltipProvider>,
  );
  for (const recent of recents) {
    await expect.element(page.getByTestId(`nav-recent-branch-${recent.path}`)).toBeInTheDocument();
  }
  await document.fonts.ready;
  return recents.map((recent) => recent.name);
}

function gapsToWindowEdges(element: Element) {
  const box = element.getBoundingClientRect();
  return {
    left: box.left,
    right: window.innerWidth - box.right,
    top: box.top,
    bottom: window.innerHeight - box.bottom,
  };
}

function expectInBottomCorner(element: Element, corner: 'bottom-left' | 'bottom-right') {
  const gaps = gapsToWindowEdges(element);
  const [near, far] = corner === 'bottom-right' ? [gaps.right, gaps.left] : [gaps.left, gaps.right];
  expect(Math.min(gaps.left, gaps.right, gaps.top, gaps.bottom)).toBeGreaterThanOrEqual(0);
  expect(Math.abs(near - gaps.bottom)).toBeLessThanOrEqual(1);
  expect(near).toBeLessThan(far);
}

function whatCoversEachVisibleName(names: readonly string[]) {
  const list = screen.getByTestId('nav-recent-list');
  const listBox = list.getBoundingClientRect();
  const covered: Record<string, string | null> = {};
  for (const name of names) {
    const nameElement = within(list).getByText(name);
    const box = nameElement.getBoundingClientRect();
    const top = Math.max(box.top, listBox.top);
    const bottom = Math.min(box.bottom, listBox.bottom);
    if (bottom - top < 1) continue;
    const hit = document.elementFromPoint((box.left + box.right) / 2, (top + bottom) / 2);
    covered[name] =
      hit !== null && nameElement.contains(hit)
        ? null
        : (hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? String(hit?.tagName));
  }
  return covered;
}

function expectEveryVisibleNameUncovered(names: readonly string[]) {
  const covered = whatCoversEachVisibleName(names);
  const visible = Object.keys(covered);
  expect(visible.length).toBeGreaterThan(0);
  expect(visible[0]).toBe(names[0]);
  expect(covered).toEqual(Object.fromEntries(visible.map((name) => [name, null])));
}

let stylesheet: HTMLStyleElement | undefined;
let initialViewport = { width: 0, height: 0 };

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  initialViewport = { width: window.innerWidth, height: window.innerHeight };
});

afterAll(async () => {
  stylesheet?.remove();
  await page.viewport(initialViewport.width, initialViewport.height);
});

afterEach(() => {
  cleanup();
  resetV1UpgradeStoreForTests();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

const WINDOW_SIZES = [
  { size: 'the default 920x680', width: 920, height: 680 },
  { size: 'the 640x560 minimum', width: 640, height: 560 },
] as const;

describe('the 1.0 card in the projects window', () => {
  test.for(
    WINDOW_SIZES.flatMap((windowSize) =>
      [2, 5, 8].map((recentCount) => ({ ...windowSize, recentCount })),
    ),
  )(
    'at $size with $recentCount recent projects, it sits in the bottom-right corner and covers no visible project name',
    async ({ width, height, recentCount }) => {
      await resizeWindowTo(width, height);
      applyV1UpgradeSnapshot(makeSnapshot());
      const names = await showProjectsWindow({ recentCount });

      expectInBottomCorner(screen.getByTestId('v1-upgrade-corner-toast'), 'bottom-right');
      expectEveryVisibleNameUncovered(names);
    },
  );

  test('in a right-to-left language, it sits in the bottom-left corner and covers no visible project name', async () => {
    const previousLocale = i18n.locale;
    const { lang: previousLang, dir: previousDir } = document.documentElement;
    onTestFinished(() => {
      i18n.activate(previousLocale);
      document.documentElement.lang = previousLang;
      document.documentElement.dir = previousDir;
      localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
    });
    await dynamicActivate('ar');
    await resizeWindowTo(920, 680);
    applyV1UpgradeSnapshot(makeSnapshot());
    const names = await showProjectsWindow({ recentCount: 5, languagePreference: 'ar' });
    await expect.poll(() => document.documentElement.dir).toBe('rtl');

    expectInBottomCorner(screen.getByTestId('v1-upgrade-corner-toast'), 'bottom-left');
    expectEveryVisibleNameUncovered(names);
  });

  test('once 1.0 has downloaded, the restart notice sits in the same bottom-right corner', async () => {
    await resizeWindowTo(920, 680);
    applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready', progressPercent: 100 }));
    await showProjectsWindow({ recentCount: 2 });

    expectInBottomCorner(screen.getByTestId('v1-upgrade-ready-notice'), 'bottom-right');
  });
});

describe("a project window's corner cards", () => {
  test('keep the 1.0 card in the bottom-left corner', async () => {
    await resizeWindowTo(920, 680);
    installDesktopBridge();
    applyV1UpgradeSnapshot(makeSnapshot());
    renderWithI18n(<CornerCardStack />);

    expectInBottomCorner(await screen.findByTestId('v1-upgrade-corner-toast'), 'bottom-left');
  });
});
