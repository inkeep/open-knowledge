import { type OnboardingCardStore, thisDeviceOnboardingStore } from '@/lib/onboarding-card-store';

export function recordOnboardingUsedAgents(
  store: OnboardingCardStore = thisDeviceOnboardingStore,
): void {
  store.markStepComplete('usedAgents');
}
