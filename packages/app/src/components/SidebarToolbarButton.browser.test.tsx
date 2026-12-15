import { cleanup, screen } from '@testing-library/react';
import { FolderPlus } from 'lucide-react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SidebarToolbarButton } from './SidebarToolbarButton';

afterEach(() => {
  cleanup();
});

test('a held toolbar button stays reachable, says why it is held and does nothing when pressed', async () => {
  const onClick = vi.fn();
  renderWithI18n(
    <TooltipProvider>
      <SidebarToolbarButton
        icon={FolderPlus}
        label="New folder"
        hold={{ reason: 'Available when setup finishes.', reasonId: 'new-folder-hold' }}
        onClick={onClick}
      />
    </TooltipProvider>,
  );
  const button = screen.getByRole('button', { name: 'New folder' });

  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(button).toHaveAccessibleDescription('Available when setup finishes.');
  await userEvent.hover(button);
  expect(await screen.findByRole('tooltip', {}, { timeout: 3_000 })).toHaveTextContent(
    'New folderAvailable when setup finishes.',
  );
  await userEvent.click(button, { force: true });
  expect(onClick).not.toHaveBeenCalled();
});

test('a toolbar button that is not held runs its action', async () => {
  const onClick = vi.fn();
  renderWithI18n(
    <TooltipProvider>
      <SidebarToolbarButton icon={FolderPlus} label="New folder" onClick={onClick} />
    </TooltipProvider>,
  );
  const button = screen.getByRole('button', { name: 'New folder' });

  expect(button.getAttribute('aria-disabled')).toBeNull();
  await userEvent.click(button);
  expect(onClick).toHaveBeenCalledOnce();
});
