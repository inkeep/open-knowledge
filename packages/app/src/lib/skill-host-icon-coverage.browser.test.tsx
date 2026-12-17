import { EDITOR_LABELS } from '@inkeep/openknowledge-core/constants/editors';
import { SkillUserTargetEditorSchema } from '@inkeep/openknowledge-core/skill-targets/schema';
import { render } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { AgentBrandIcon } from '@/components/AgentIconCluster';

describe('skill host icon coverage', () => {
  test('every user-global install target renders its own named mark', () => {
    for (const host of SkillUserTargetEditorSchema.options) {
      const { container, unmount } = render(<AgentBrandIcon host={host} />);
      expect(container.querySelector('svg title')?.textContent, host).toBe(
        `${EDITOR_LABELS[host]} icon`,
      );
      unmount();
    }
  });

  test('the vendor-neutral hub renders a sparkles mark', () => {
    const { container } = render(<AgentBrandIcon host="agents" />);
    expect(container.querySelector('svg.lucide-sparkles')).not.toBeNull();
  });
});
