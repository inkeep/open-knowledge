import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import type { StandInRequest } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { loadSkillFileText } from '@/lib/skills-api';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileViewer } from './SkillFileViewer';

vi.mock(import('@/lib/skills-api'), { spy: true });

function serveFile(response: string | Response) {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.files.get', (request) => {
    if (typeof response !== 'string') return response;
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return { path, text: response, etag: '"fixture"' };
  });
  return endpoint.requests;
}

function expectFileRead(requests: readonly StandInRequest[], path: string) {
  expect(requests.map(({ url }) => [url.pathname, url.searchParams.get('path')])).toContainEqual([
    '/v1/local/device/skills/trip-log/files',
    path,
  ]);
}

beforeEach(() => {
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (brainApiRoute(input) === 'skills') {
      return Promise.resolve(
        Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} }),
      );
    }
    return fetch(input, init);
  });
});

describe('SkillFileViewer scope-aware bundle-file reads', () => {
  afterEach(() => {
    cleanup();
    switchBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
  });

  test('global reference (.md) renders as formatted markdown (not source)', async () => {
    const path = 'references/guide.md';
    const reads = serveFile('# Reference body\n\nSome **bold** prose.\n');
    const { container, findByRole } = renderWithI18n(
      <SkillFileViewer scope="global" name="trip-log" path={path} />,
    );

    await findByRole('heading', { name: 'Reference body' });
    expectFileRead(reads, path);
    expect(container.querySelector('[data-skill-markdown-viewer]')).not.toBeNull();
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.textContent ?? '').not.toContain('# Reference body');
    expect(container.textContent ?? '').not.toContain('**bold**');
    expect(container.querySelector('[contenteditable="true"]')).toBeNull();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
  });

  test('global script (.sh) renders through the source TextViewer', async () => {
    const path = 'scripts/run.sh';
    const reads = serveFile('echo hi');
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="trip-log" path={path} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-text-viewer-state="loaded"]')).not.toBeNull();
    });
    expectFileRead(reads, path);
    expect(container.querySelector('[data-text-viewer-extension="sh"]')).not.toBeNull();
    expect(container.querySelector('[data-skill-markdown-viewer]')).toBeNull();
  });

  test('closing the viewer cancels its pending bundle-file read', async () => {
    const held = Promise.withResolvers<Response>();
    const endpoint = serveDeviceSkills();
    onTestFinished(() => held.resolve(new Response(null, { status: 404 })));
    endpoint.answerLocal('device.skills.files.get', () => held.promise);
    const { unmount } = renderWithI18n(
      <SkillFileViewer scope="global" name="trip-log" path="references/guide.md" />,
    );

    await vi.waitFor(() => expect(loadSkillFileText).toHaveBeenCalled());
    const signal = vi.mocked(loadSkillFileText).mock.lastCall?.[1];
    expect(signal?.aborted).toBe(false);

    unmount();

    expect(signal?.aborted).toBe(true);
  });

  test('a failed markdown read lands in the error pane (terminal, not perpetual loading)', async () => {
    serveFile(new Response(null, { status: 404 }));
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="trip-log" path="references/missing.md" />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-skill-markdown-state="error"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-skill-markdown-state="loading"]')).toBeNull();
    expect(container.querySelector('a[href*="/assets/download"]')).toBeNull();
  });

  test('a references/ bundle-path chip is decorated as a clickable skill-path link (PRD-7607 part 2)', async () => {
    serveFile('See `references/pressure-testing.md` for the drill.\n');
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="trip-log" path="references/guide.md" />,
    );

    await waitFor(() => {
      expect(container.querySelector('.ok-skill-path-link[data-skill-path]')).not.toBeNull();
    });
    expect(container.querySelector('[data-skill-path]')?.getAttribute('data-skill-path')).toBe(
      'references/pressure-testing.md',
    );
  });

  test('shows the read-only eye banner so the read-only state is visible (§8.11)', () => {
    hideDeviceSkills();
    setBrainRuntime(true);
    const { getByText } = renderWithI18n(
      <SkillFileViewer scope="global" name="trip-log" path="scripts/run.sh" />,
    );
    expect(getByText('Read-only file in the', { exact: false }).textContent).toBe(
      'Read-only file in the trip-log skill',
    );
  });
});
