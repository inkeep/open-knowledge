import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AgentSetupCard } from './AgentSetupCard';

const { recordOnboardingUsedAgents } = vi.hoisted(() => ({
  recordOnboardingUsedAgents: vi.fn(),
}));
vi.mock('@/lib/onboarding-signals', () => ({ recordOnboardingUsedAgents }));

afterEach(() => {
  cleanup();
  recordOnboardingUsedAgents.mockClear();
});

test('opening agent setup checks off Use with agents', async () => {
  installClients(
    createWebClients({
      cloudServer:
        parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
  expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
  renderWithI18n(<AgentSetupCard />);
  await expect
    .element(page.getByRole('heading', { name: 'Use agents with OpenKnowledge' }))
    .toBeVisible();
  expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
});
