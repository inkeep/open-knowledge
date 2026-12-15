import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SidebarFooter } from '@/components/ui/base-sidebar';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import { createOnboardingCardStore, type OnboardingCardStore } from '@/lib/onboarding-card-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellOnboardingChecklist } from './ShellOnboardingCard';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanup);

function openChecklist() {
  const store = createOnboardingCardStore(undefined);
  store.activate();
  store.markStepComplete('brain');
  return store;
}

function renderRailedSidebar(store: OnboardingCardStore) {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ShellSidebarProvider defaultOpen={false}>
          <ShellSidebar aria-label="Workspace">
            <SidebarFooter>
              <ShellOnboardingChecklist store={store} agentsStore={store} />
            </SidebarFooter>
          </ShellSidebar>
        </ShellSidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

test('in the collapsed icon rail the checklist is hidden and still announces completion', async () => {
  const store = openChecklist();
  renderRailedSidebar(store);

  const heading = page.getByText('Get set up', { exact: true });
  await expect.poll(() => heading.query()).not.toBeNull();
  await expect.element(heading).not.toBeVisible();
  const footer = heading.element().closest('[data-slot="sidebar-footer"]');
  const status = footer?.querySelector('[role="status"]');
  if (!(status instanceof HTMLElement)) throw new Error('the checklist has no status region');
  const expectExposed = () => {
    expect(status.isConnected).toBe(true);
    expect(status.checkVisibility()).toBe(true);
    expect(status.closest('[aria-hidden="true"]')).toBeNull();
  };
  expectExposed();
  expect(status.textContent?.trim()).toBe('');

  store.markStepComplete('file');
  store.markStepComplete('usedAgents');

  await expect.poll(() => status.textContent?.trim()).toBe("You're all set up!");
  expectExposed();
  expect(footer?.querySelector('section')?.checkVisibility()).toBe(false);
});

test('the collapsed rail shows progress in place of the checklist', async () => {
  renderRailedSidebar(openChecklist());

  await expect.element(page.getByRole('img', { name: 'Get set up · 1 of 3' })).toBeVisible();
  await expect.element(page.getByText('Get set up', { exact: true })).not.toBeVisible();
});

test('the collapsed rail shows no progress once every step is done', async () => {
  const store = openChecklist();
  renderRailedSidebar(store);
  await expect.element(page.getByRole('img', { name: 'Get set up · 1 of 3' })).toBeVisible();

  store.markStepComplete('file');
  store.markStepComplete('usedAgents');

  await expect.poll(() => page.getByTestId('onboarding-progress-ring').query()).toBeNull();
});

test('the checklist keeps its layout while the hovered rail expands', async () => {
  renderRailedSidebar(openChecklist());
  const sidebar = page.getByRole('navigation', { name: 'Workspace' }).element();
  if (!(sidebar instanceof HTMLElement)) throw new Error('the sidebar is not an element');
  sidebar.style.transitionDuration = '600s';
  onTestFinished(() => userEvent.unhover(document.body));

  await userEvent.hover(sidebar);

  const checklist = page.getByRole('region', { name: 'Get set up' });
  await expect.element(checklist).toBeInTheDocument();
  const expansion = sidebar
    .getAnimations()
    .find(
      (animation) => animation instanceof CSSTransition && animation.transitionProperty === 'width',
    );
  if (expansion === undefined) throw new Error('the sidebar is not expanding');
  const expandingWidth = sidebar.getBoundingClientRect().width;
  const expandingHeight = checklist.element().getBoundingClientRect().height;
  expansion.finish();

  expect(expandingWidth).toBeLessThan(sidebar.getBoundingClientRect().width / 2);
  expect(expandingHeight).toBe(checklist.element().getBoundingClientRect().height);
});

test('the checklist fits inside the drawer of a very narrow window', async () => {
  await page.viewport(240, 800);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ShellSidebarProvider openLocked>
          <ShellSidebar aria-label="Workspace">
            <SidebarFooter>
              <ShellOnboardingChecklist
                store={openChecklist()}
                agentsStore={createOnboardingCardStore(undefined)}
              />
            </SidebarFooter>
          </ShellSidebar>
        </ShellSidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );

  const checklist = page.getByRole('region', { name: 'Get set up' });
  await expect.element(checklist).toBeVisible();
  const footer = checklist.element().closest('[data-slot="sidebar-footer"]');
  if (footer === null) throw new Error('the checklist is not in a footer');
  expect(checklist.element().getBoundingClientRect().width).toBeLessThanOrEqual(
    footer.getBoundingClientRect().width,
  );
});
