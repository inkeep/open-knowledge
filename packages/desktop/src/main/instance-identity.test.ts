import { describe, expect, test } from 'vitest';
import { DESKTOP_VARIANTS } from '../shared/desktop-variant.ts';
import {
  combineInstanceLabels,
  formatInstanceAppName,
  resolveInstanceLabel,
  resolveWindowInstanceLabels,
} from './instance-identity.ts';

describe('resolveInstanceLabel', () => {
  test('returns null for the default install userData names', () => {
    expect(resolveInstanceLabel('/Users/me/Library/Application Support/OpenKnowledge')).toBeNull();
    expect(resolveInstanceLabel('/Users/me/Library/Application Support/Open Knowledge')).toBeNull();
    expect(
      resolveInstanceLabel('/Users/me/Library/Application Support/OpenKnowledge Beta'),
    ).toBeNull();
    expect(
      resolveInstanceLabel('/Users/me/Library/Application Support/OpenKnowledge Cloud'),
    ).toBeNull();
    expect(resolveInstanceLabel('/tmp/Electron')).toBeNull();
  });

  test('uses the userData basename for launcher-style instance dirs', () => {
    expect(resolveInstanceLabel('/Users/me/.openknowledge/instances/work')).toBe('work');
    expect(resolveInstanceLabel('/Users/me/.openknowledge/instances/review-2')).toBe('review-2');
  });

  test('unwraps the dev OK_INSTANCE sibling-dir form to the bare name', () => {
    expect(resolveInstanceLabel('/Users/me/Library/Application Support/OpenKnowledge (a)')).toBe(
      'a',
    );
    expect(resolveInstanceLabel('/data/Open Knowledge (feature-x)')).toBe('feature-x');
  });

  test.each(['OpenKnowledge Beta', 'OpenKnowledge Cloud'])(
    'unwraps the %s sibling-dir form to the bare name',
    (productName) => {
      expect(resolveInstanceLabel(`/profile/${productName} (worktree)`)).toBe('worktree');
    },
  );

  test('returns null when the basename trims to empty', () => {
    expect(resolveInstanceLabel('/Users/me/.openknowledge/instances/   ')).toBeNull();
  });
});

describe('formatInstanceAppName', () => {
  test('suffixes the app name with the label', () => {
    expect(formatInstanceAppName('OpenKnowledge', 'work')).toBe('OpenKnowledge (work)');
  });
});

describe('combineInstanceLabels', () => {
  test('reuses one label surface for product and dev identities', () => {
    expect(combineInstanceLabels('Beta', 'work')).toBe('Beta · work');
    expect(combineInstanceLabels('Beta', null)).toBe('Beta');
    expect(combineInstanceLabels('Cloud', null)).toBe('Cloud');
    expect(combineInstanceLabels(null, null)).toBeNull();
  });
});

describe('resolveWindowInstanceLabels', () => {
  test('the Beta product label names the window but stays out of the renderer header', () => {
    expect(resolveWindowInstanceLabels('Beta', null)).toEqual({ title: 'Beta', renderer: null });
  });

  test('a parallel instance label names the window and reaches the renderer header', () => {
    expect(resolveWindowInstanceLabels('Beta', 'work')).toEqual({
      title: 'Beta · work',
      renderer: 'work',
    });
    expect(resolveWindowInstanceLabels(null, 'work')).toEqual({ title: 'work', renderer: 'work' });
  });

  test('a default install carries no label anywhere', () => {
    expect(resolveWindowInstanceLabels(null, null)).toEqual({ title: null, renderer: null });
  });

  test('each desktop variant names itself in the window title and not in the header', () => {
    const labels = Object.fromEntries(
      Object.entries(DESKTOP_VARIANTS).map(([name, variant]) => [
        name,
        resolveWindowInstanceLabels(variant.instanceLabel, null),
      ]),
    );
    expect(labels).toEqual({
      stable: { title: null, renderer: null },
      beta: { title: 'Beta', renderer: null },
      'legacy-beta': { title: null, renderer: null },
      cloud: { title: 'Cloud', renderer: null },
      oss: { title: 'OSS', renderer: null },
    });
  });
});
