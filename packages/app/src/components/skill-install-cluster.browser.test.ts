import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  applyInstallClusters,
  HOST_POOL_KEY_ATTR,
  type RowInstallDecor,
} from './skill-install-cluster';

const decor = {
  kind: 'icons',
  poolKeys: ['claude', 'codex'],
  title: 'Installed in Claude, Codex',
} satisfies RowInstallDecor;

let shadow: ShadowRoot;

describe('install cluster hints', () => {
  beforeEach(() => {
    const host = document.createElement('div');
    document.body.append(host);
    onTestFinished(() => host.remove());
    shadow = host.attachShadow({ mode: 'open' });
    const row = document.createElement('div');
    row.dataset.type = 'item';
    row.dataset.itemPath = 'Project/my-skill/';
    shadow.append(row);

    const iconPool = document.createElement('div');
    for (const key of decor.poolKeys) {
      const icon = document.createElement('span');
      icon.setAttribute(HOST_POOL_KEY_ATTR, key);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      icon.append(svg);
      iconPool.append(icon);
    }

    applyInstallClusters(shadow, { decorFor: () => decor, iconPool, version: 'light' });
  });

  test('the cluster names its install paths on hover and to assistive tech', () => {
    const cluster = page.getByRole('img', { name: decor.title }).element();
    expect(cluster.getAttribute('title')).toBe(decor.title);
    expect(cluster.getAttribute('data-ok-cluster-hint')).toBe(decor.title);
    expect(cluster.getAttribute('aria-label')).toBe(decor.title);
  });

  test('a cluster renders no tooltip of its own', async () => {
    const cluster = page.getByRole('img', { name: decor.title });
    await cluster.hover();
    expect(cluster.element().matches(':hover')).toBe(true);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(shadow.querySelector('[role="tooltip"]')).toBeNull();
  });
});
