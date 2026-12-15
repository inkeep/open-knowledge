import { describe, expect, test } from 'vitest';
import { OK_ROOT_PATH, preMovePath } from './pre-move-path.mjs';

describe('preMovePath', () => {
  test('maps a path in the Open Knowledge folder to where a commit from before the move has it', () => {
    expect(preMovePath(`${OK_ROOT_PATH}/packages/server/cloud-tool-contract.json`)).toBe(
      'public/open-knowledge/packages/server/cloud-tool-contract.json',
    );
    expect(preMovePath(OK_ROOT_PATH)).toBe('public/open-knowledge');
  });

  test('has no earlier path for anything outside the folder, a sibling folder included', () => {
    expect(preMovePath('scripts/check-agent.mjs')).toBeNull();
    expect(preMovePath('public/openknowledge-plugins/README.md')).toBeNull();
    expect(preMovePath('packages/server/cloud-tool-contract.json')).toBeNull();
  });
});
