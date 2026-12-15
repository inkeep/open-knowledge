import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillRevealMenuItem } from './skill-actions';

const showItemInFolder = vi.fn();

function setBridge(platform: 'darwin' | 'win32' | 'linux' | null) {
  if (platform === null) {
    Reflect.deleteProperty(window, 'okDesktop');
    return;
  }
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { platform, shell: { showItemInFolder } },
  });
}

async function renderItem(absolutePath: string | undefined) {
  renderWithI18n(
    <DropdownMenu open>
      <DropdownMenuTrigger />
      <DropdownMenuContent>
        <SkillRevealMenuItem absolutePath={absolutePath} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await screen.findByRole('menu');
}

describe('SkillRevealMenuItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setBridge('darwin');
  });

  afterEach(() => {
    cleanup();
    setBridge(null);
  });

  test('reveals the given path when clicked', async () => {
    await renderItem('/Users/tester/.claude/skills/demo/SKILL.md');

    await userEvent.click(screen.getByText('Reveal in Finder'));

    expect(showItemInFolder).toHaveBeenCalledWith('/Users/tester/.claude/skills/demo/SKILL.md');
  });

  test('renders nothing when the path is unknown', async () => {
    await renderItem(undefined);

    expect(screen.queryByText('Reveal in Finder')).toBeNull();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  test('renders nothing off desktop, where there is no bridge to reveal through', async () => {
    setBridge(null);
    await renderItem('/Users/tester/.claude/skills/demo/SKILL.md');

    expect(screen.queryByText('Reveal in Finder')).toBeNull();
  });

  test('names the platform file manager rather than always saying Finder', async () => {
    setBridge('win32');
    await renderItem('C:\\Users\\tester\\.claude\\skills\\demo\\SKILL.md');
    expect(screen.getByText('Reveal in File Explorer')).toBeTruthy();
    expect(screen.queryByText('Reveal in Finder')).toBeNull();
  });

  test('uses the neutral Linux verb — no stable file-manager brand to reveal in', async () => {
    setBridge('linux');
    await renderItem('/home/tester/.claude/skills/demo/SKILL.md');
    expect(screen.getByText('Open containing folder')).toBeTruthy();
  });
});
