import type { CaptureResult, PostHog, PostHogConfig } from 'posthog-js';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

const posthog = {
  init: vi.fn(),
  identify: vi.fn(),
  opt_in_capturing: vi.fn(),
  opt_out_capturing: vi.fn(),
  reset: vi.fn(),
} as unknown as PostHog;
const sdkImports = vi.fn();

let configuration: Partial<PostHogConfig> | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.doMock('posthog-js/dist/module.no-external', () => {
    sdkImports();
    return { default: posthog };
  });
  vi.stubEnv('VITE_POSTHOG_PROJECT_TOKEN', 'phc_test_project');
  vi.stubEnv('VITE_POSTHOG_HOST', undefined);
  vi.stubGlobal('window', { location: { pathname: '/', origin: 'https://app.example' } });
  configuration = undefined;
  vi.mocked(posthog.init).mockImplementation((_token, options) => {
    configuration = options;
    options?.loaded?.(posthog);
    return posthog;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function pageview(accountId: string): CaptureResult {
  return {
    event: '$pageview',
    properties: { distinct_id: accountId },
    timestamp: new Date('2026-11-11T00:00:00Z'),
  };
}

test('does not initialize while authentication is unresolved or signed out', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount(null);
  expect(posthog.init).not.toHaveBeenCalled();
  expect(sdkImports).not.toHaveBeenCalled();
});

test.each([undefined, '', '  '])('stays inactive without a project token %s', async (token) => {
  vi.stubEnv('VITE_POSTHOG_PROJECT_TOKEN', token);
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  expect(posthog.init).not.toHaveBeenCalled();
  expect(posthog.opt_in_capturing).not.toHaveBeenCalled();
});

test('enables capture for the verified account with the configured project and host', async () => {
  vi.stubEnv('VITE_POSTHOG_PROJECT_TOKEN', ' phc_test_project ');
  vi.stubEnv('VITE_POSTHOG_HOST', ' https://eu.i.posthog.com ');
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  expect(posthog.init).toHaveBeenCalledWith(
    'phc_test_project',
    expect.objectContaining({
      defaults: '2026-08-30',
      api_host: 'https://eu.i.posthog.com',
      opt_out_capturing_by_default: true,
      opt_out_persistence_by_default: true,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
      advanced_disable_flags: true,
      save_campaign_params: false,
      save_referrer: false,
      mask_all_text: true,
      mask_all_element_attributes: true,
    }),
  );
  expect(posthog.identify).toHaveBeenCalledWith('account-1');
  expect(posthog.opt_in_capturing).toHaveBeenCalledWith({ captureEventName: false });
  const allowed = pageview('account-1');
  expect(configuration?.before_send?.(allowed)).toEqual(allowed);
  expect(configuration?.before_send?.(pageview('anonymous'))).toBeNull();
});

test('uses the SDK host default when only a project token is configured', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  expect(configuration).not.toHaveProperty('api_host');
});

test.each([
  { dev: true, debug: 'true', previews: 1 },
  { dev: true, debug: undefined, previews: 0 },
  { dev: true, debug: 'false', previews: 0 },
  { dev: false, debug: 'true', previews: 0 },
])(
  'previews only accepted, scrubbed events with dev=$dev and debug=$debug',
  async ({ dev, debug, previews }) => {
    vi.stubEnv('DEV', dev);
    vi.stubEnv('VITE_TELEMETRY_DEBUG', debug);
    const preview = vi.spyOn(console, 'dir').mockImplementation(() => {});
    onTestFinished(() => preview.mockRestore());
    const { setPostHogAccount } = await import('./posthog');
    await setPostHogAccount('account-1');
    const event = pageview('account-1');
    event.properties.$current_url =
      'https://app.example/acme-team/strategy/~/private.md?token=secret';
    expect(configuration?.before_send?.(pageview('another-account'))).toBeNull();
    const sent = configuration?.before_send?.(event);
    expect(sent?.properties.$current_url).toBe('https://app.example/:workspace/:brain/~');
    expect(preview).toHaveBeenCalledTimes(previews);
    if (previews) expect(preview).toHaveBeenCalledWith({ posthog: sent });
  },
);

test('blocks captures after the account session ends', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  await setPostHogAccount(null);
  expect(posthog.opt_out_capturing).toHaveBeenCalled();
  expect(posthog.reset).toHaveBeenCalled();
  expect(configuration?.before_send?.(pageview('account-1'))).toBeNull();
  expect(configuration?.before_send?.(pageview('anonymous'))).toBeNull();
});

test('keeps this tab blocked if another tab opts back in', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  await setPostHogAccount(null);
  posthog.opt_in_capturing();
  expect(configuration?.before_send?.(pageview('account-1'))).toBeNull();
});

test('accepts only the newly verified account after an account change', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  await setPostHogAccount('account-2');
  expect(posthog.identify).toHaveBeenLastCalledWith('account-2');
  expect(configuration?.before_send?.(pageview('account-1'))).toBeNull();
  const allowed = pageview('account-2');
  expect(configuration?.before_send?.(allowed)).toEqual(allowed);
  expect(posthog.init).toHaveBeenCalledTimes(1);
});

test('keeps the active session when the same account is rechecked', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  vi.clearAllMocks();
  await setPostHogAccount('account-1');
  expect(posthog.reset).not.toHaveBeenCalled();
  expect(posthog.init).not.toHaveBeenCalled();
});

test('does not activate a signed-out account when SDK loading completes later', async () => {
  vi.mocked(posthog.init).mockImplementation((_token, options) => {
    configuration = options;
    return posthog;
  });
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  await setPostHogAccount(null);
  configuration?.loaded?.(posthog);
  expect(posthog.identify).not.toHaveBeenCalled();
  expect(posthog.opt_in_capturing).not.toHaveBeenCalled();
});

test('does not initialize if the account signs out while the SDK downloads', async () => {
  const downloaded = Promise.withResolvers<{ default: PostHog }>();
  vi.doMock('posthog-js/dist/module.no-external', () => downloaded.promise);
  const { setPostHogAccount } = await import('./posthog');
  const loading = setPostHogAccount('account-1');
  await setPostHogAccount(null);
  downloaded.resolve({ default: posthog });
  await loading;
  expect(posthog.init).not.toHaveBeenCalled();
  await setPostHogAccount('account-1');
  expect(posthog.init).toHaveBeenCalledTimes(1);
});

test('shares the SDK download and initializes the latest verified account', async () => {
  const downloaded = Promise.withResolvers<{ default: PostHog }>();
  vi.doMock('posthog-js/dist/module.no-external', () => downloaded.promise);
  const { setPostHogAccount } = await import('./posthog');
  const first = setPostHogAccount('account-1');
  const second = setPostHogAccount('account-2');
  downloaded.resolve({ default: posthog });
  await Promise.all([first, second]);
  expect(posthog.init).toHaveBeenCalledTimes(1);
  expect(posthog.identify).toHaveBeenCalledExactlyOnceWith('account-2');
});

test('can retry an SDK download after a later account verification', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.doMock('posthog-js/dist/module.no-external', () => {
    throw new Error('SDK download failed');
  });
  try {
    const { setPostHogAccount } = await import('./posthog');
    await setPostHogAccount('account-1');
    expect(posthog.init).not.toHaveBeenCalled();
    vi.doMock('posthog-js/dist/module.no-external', () => ({ default: posthog }));
    await setPostHogAccount('account-1');
    expect(posthog.init).toHaveBeenCalledTimes(1);
  } finally {
    warning.mockRestore();
  }
});

test("pausing drops this window's events without touching shared consent", async () => {
  const { setPostHogAccount, setPostHogCapturePaused } = await import('./posthog');
  await setPostHogAccount('account-1');
  setPostHogCapturePaused(true);
  expect(configuration?.before_send?.(pageview('account-1'))).toBeNull();
  expect(posthog.opt_out_capturing).not.toHaveBeenCalled();
  expect(posthog.reset).toHaveBeenCalledTimes(1);
  setPostHogCapturePaused(false);
  const allowed = pageview('account-1');
  expect(configuration?.before_send?.(allowed)).toEqual(allowed);
});

test.each(['/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/', '/lone_file'])(
  'drops an event captured once the window has moved to %s',
  async (pathname) => {
    const { setPostHogAccount } = await import('./posthog');
    await setPostHogAccount('account-1');
    window.location.pathname = pathname;
    expect(configuration?.before_send?.(pageview('account-1'))).toBeNull();
  },
);

test.each(['/this-device', '/this-device/'])(
  'keeps capturing on This Computer home at %s',
  async (pathname) => {
    const { setPostHogAccount } = await import('./posthog');
    await setPostHogAccount('account-1');
    window.location.pathname = pathname;
    const allowed = pageview('account-1');
    expect(configuration?.before_send?.(allowed)).toEqual(allowed);
  },
);

test('does not start the SDK when the download finishes while this window is paused', async () => {
  const downloaded = Promise.withResolvers<{ default: PostHog }>();
  vi.doMock('posthog-js/dist/module.no-external', () => downloaded.promise);
  const { setPostHogAccount, setPostHogCapturePaused } = await import('./posthog');
  const loading = setPostHogAccount('account-1');
  setPostHogCapturePaused(true);
  downloaded.resolve({ default: posthog });
  await loading;
  expect(posthog.init).not.toHaveBeenCalled();
  setPostHogCapturePaused(false);
  await setPostHogAccount('account-1');
  expect(posthog.init).toHaveBeenCalledTimes(1);
  expect(posthog.identify).toHaveBeenCalledExactlyOnceWith('account-1');
});

test('waits to identify an SDK that finishes loading while this window is paused', async () => {
  vi.mocked(posthog.init).mockImplementation((_token, options) => {
    configuration = options;
    return posthog;
  });
  const { setPostHogAccount, setPostHogCapturePaused } = await import('./posthog');
  await setPostHogAccount('account-1');
  setPostHogCapturePaused(true);
  configuration?.loaded?.(posthog);
  expect(posthog.identify).not.toHaveBeenCalled();
  expect(posthog.opt_in_capturing).not.toHaveBeenCalled();
  setPostHogCapturePaused(false);
  expect(posthog.identify).toHaveBeenCalledExactlyOnceWith('account-1');
  expect(posthog.opt_in_capturing).toHaveBeenCalledWith({ captureEventName: false });
});

test('does not start the SDK when the download finishes after the window moved to a local brain', async () => {
  const downloaded = Promise.withResolvers<{ default: PostHog }>();
  vi.doMock('posthog-js/dist/module.no-external', () => downloaded.promise);
  const { setPostHogAccount } = await import('./posthog');
  const loading = setPostHogAccount('account-1');
  window.location.pathname = '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/';
  downloaded.resolve({ default: posthog });
  await loading;
  expect(posthog.init).not.toHaveBeenCalled();
});

test('sends route templates and no file path, page title or element text', async () => {
  const { setPostHogAccount } = await import('./posthog');
  await setPostHogAccount('account-1');
  const page =
    'https://app.example/acme/q4-roadmap/~/plans/q4-roadmap.md?documentPath=q4-roadmap#Quarterly';
  const event: CaptureResult = {
    uuid: 'event-1',
    event: '$autocapture',
    properties: {
      distinct_id: 'account-1',
      $current_url: page,
      $pathname: '/acme/q4-roadmap/~/plans/q4-roadmap.md',
      $host: 'app.example',
      $referrer: 'https://app.example/acme/q4-roadmap/plans/q4-roadmap.md',
      $referring_domain: 'app.example',
      $prev_pageview_pathname: '/acme/q4-roadmap/~/plans/q4-roadmap.md',
      $session_entry_url: 'https://search.example/results?q=q4-roadmap',
      title: 'q4-roadmap · Quarterly revenue · Acme',
      $browser: 'Chrome',
      $elements: [
        {
          tag_name: 'a',
          nth_child: 1,
          nth_of_type: 1,
          classes: ['tree-row'],
          $el_text: 'Quarterly revenue',
          href: '/acme/q4-roadmap/~/plans/q4-roadmap.md',
          attr_id: 'q4-roadmap',
          attr__href: '/acme/q4-roadmap/~/plans/q4-roadmap.md',
          attr__aria_label: 'Open q4-roadmap',
        },
      ],
      $elements_chain:
        'a.tree-row:attr__aria_label="Open q4-roadmap"attr__href="/acme/q4-roadmap/~/plans/q4-roadmap.md"attr_id="q4-roadmap"href="/acme/q4-roadmap/~/plans/q4-roadmap.md"nth-child="1"nth-of-type="1"text="Quarterly \\"revenue\\""',
      $heatmap_data: {
        [page]: [{ x: 1, y: 2 }],
        'https://app.example/acme/q4-roadmap/other.md': [{ x: 3, y: 4 }],
      },
    },
    $set_once: {
      $initial_current_url: page,
      $initial_pathname: '/acme/q4-roadmap/~/plans/q4-roadmap.md',
    },
    timestamp: new Date('2026-11-11T00:00:00Z'),
  };
  const sent = configuration?.before_send?.(event);
  expect(JSON.stringify(sent)).not.toMatch(/q4-roadmap|Quarterly|docName|documentPath/);
  expect(sent).toEqual({
    uuid: 'event-1',
    event: '$autocapture',
    properties: {
      distinct_id: 'account-1',
      $current_url: 'https://app.example/:workspace/:brain/~',
      $pathname: '/:workspace/:brain/~',
      $host: 'app.example',
      $referrer: 'https://app.example/:workspace/:brain/:path',
      $referring_domain: 'app.example',
      $prev_pageview_pathname: '/:workspace/:brain/~',
      $session_entry_url: 'https://search.example',
      $browser: 'Chrome',
      $elements: [{ tag_name: 'a', nth_child: 1, nth_of_type: 1, classes: ['tree-row'] }],
      $elements_chain: 'a.tree-row:nth-child="1"nth-of-type="1"',
      $heatmap_data: {
        'https://app.example/:workspace/:brain/~': [{ x: 1, y: 2 }],
        'https://app.example/:workspace/:brain/:path': [{ x: 3, y: 4 }],
      },
    },
    $set_once: {
      $initial_current_url: 'https://app.example/:workspace/:brain/~',
      $initial_pathname: '/:workspace/:brain/~',
    },
    timestamp: new Date('2026-11-11T00:00:00Z'),
  });
});
