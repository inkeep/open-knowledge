import { describe, expect, test } from 'vitest';
import { menuDispatchHelpLinkUrl } from '../../src/main/menu-dispatch-help-link.ts';

describe('menuDispatchHelpLinkUrl', () => {
  test.each([
    ['open-github', 'https://github.com/inkeep/openknowledge'],
    ['open-docs', 'https://docs.openknowledge.com'],
    ['open-discord', 'https://discord.gg/VRKk2EaGHN'],
  ] as const)('%s opens %s', (command, url) => {
    expect(menuDispatchHelpLinkUrl(command)).toBe(url);
  });
});
