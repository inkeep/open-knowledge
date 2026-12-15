import { render } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { AgentBrandIcon } from './AgentIconCluster.tsx';

describe('AgentBrandIcon — config-dir folder hosts', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  test('a plain folder host renders the folder mark', () => {
    const { container } = render(<AgentBrandIcon host="docs/skills" />);
    expect(container.querySelector('svg.lucide-folder')).not.toBeNull();
    expect(container.querySelector('.ok-blob-body')).toBeNull();
  });

  test('the config dir renders the blob under its current, retired and case-variant names', () => {
    for (const host of ['.openknowledge/skills', '.ok/skills', '.OPEN-KNOWLEDGE/skills']) {
      const { container, unmount } = render(<AgentBrandIcon host={host} />);
      expect({ host, blob: container.querySelector('.ok-blob-body') !== null }).toEqual({
        host,
        blob: true,
      });
      expect(container.querySelector('svg.lucide-folder')).toBeNull();
      unmount();
    }
  });
});
