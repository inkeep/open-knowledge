import { onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { PROACTIVE_CARDS_STORAGE_NAME } from '@/lib/proactive-cards-store';

export const DAY_MS = 24 * 60 * 60 * 1000;

export function seedProactiveCards(state: object): void {
  localStorage.setItem(PROACTIVE_CARDS_STORAGE_NAME, JSON.stringify(state));
  onTestFinished(() => localStorage.removeItem(PROACTIVE_CARDS_STORAGE_NAME));
}

export function storedProactiveCards(): { doneAt?: Record<string, number | null> } {
  return JSON.parse(localStorage.getItem(PROACTIVE_CARDS_STORAGE_NAME) ?? '{}');
}

export function cornerCardCount(): number | undefined {
  return document.querySelector('[data-testid="corner-card-stack-column"]')?.childElementCount;
}

export function cornerRegion() {
  return page.getByRole('region', { name: 'Updates and feedback', exact: true });
}
