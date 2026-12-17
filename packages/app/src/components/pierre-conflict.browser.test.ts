import { UnresolvedFile } from '@pierre/diffs';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { okPierreTheme } from '@/lib/pierre-theme';
import { DIFF3_FIXTURE, pierreShadow } from './pierre-conflict.test-helper';

function mountConflict(options: ConstructorParameters<typeof UnresolvedFile>[0]) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  onTestFinished(() => host.remove());
  const instance = new UnresolvedFile({ ...options, theme: okPierreTheme() });
  onTestFinished(() => instance.cleanUp());
  instance.render({ file: { name: 'test.md', contents: DIFF3_FIXTURE }, containerWrapper: host });
  return { host, instance };
}

describe('Pierre diff3 conflict rendering', () => {
  test('diff3 fixture renders the full ordered row set including marker-base', async () => {
    const { host } = mountConflict({ onMergeConflictAction: () => {} });
    await expect.element(page.getByText('>>>>>>> theirs', { exact: true })).toBeInTheDocument();

    const shadow = pierreShadow(host);
    const rows = Array.from(shadow.querySelectorAll('[data-merge-conflict]'));
    const types = rows.map((r) => r.getAttribute('data-merge-conflict'));

    expect(types).toContain('marker-start');
    expect(types).toContain('current');
    expect(types).toContain('marker-base');
    expect(types).toContain('marker-separator');
    expect(types).toContain('incoming');
    expect(types).toContain('marker-end');

    const startIdx = types.indexOf('marker-start');
    const currentIdx = types.lastIndexOf('current');
    const baseIdx = types.indexOf('marker-base');
    const sepIdx = types.indexOf('marker-separator');
    const incomingIdx = types.lastIndexOf('incoming');
    const endIdx = types.indexOf('marker-end');

    expect(startIdx).toBeLessThan(currentIdx);
    expect(currentIdx).toBeLessThan(baseIdx);
    expect(baseIdx).toBeLessThan(sepIdx);
    expect(sepIdx).toBeLessThan(incomingIdx);
    expect(incomingIdx).toBeLessThan(endIdx);
  });

  test('render with forceRender reuses the same diffs-container element and shadow root (no remount)', async () => {
    const resolutions: NonNullable<ReturnType<UnresolvedFile['resolveConflict']>>[] = [];
    const { host, instance } = mountConflict({
      onMergeConflictAction: ({ conflict, resolution }) => {
        const resolved = instance.resolveConflict(conflict.conflictIndex, resolution);
        assert(resolved, 'the current-side action resolves the rendered conflict');
        resolutions.push(resolved);
      },
    });
    const currentSide = page.getByRole('button', { name: 'Accept current change', exact: true });
    await expect.element(currentSide).toBeInTheDocument();
    const diffsEl = host.querySelector('diffs-container');
    const shadowBefore = pierreShadow(host);

    await currentSide.click();

    expect(resolutions).toHaveLength(1);
    const [resolved] = resolutions;
    assert(resolved);
    instance.render({ ...resolved, forceRender: true });

    await expect.element(currentSide).not.toBeInTheDocument();

    expect(host.querySelector('diffs-container')).toBe(diffsEl);
    expect(pierreShadow(host)).toBe(shadowBefore);
  });
});
