import { onTestFinished } from 'vitest';

export interface CaughtNavigation {
  readonly navigationType: NavigationType;
  readonly url: string;
}

export function catchPageNavigations(): readonly CaughtNavigation[] {
  const caught: CaughtNavigation[] = [];
  const { navigation } = window;
  function keepThisDocument(event: NavigateEvent): void {
    if (event.destination.sameDocument) return;
    event.preventDefault();
    caught.push({ navigationType: event.navigationType, url: event.destination.url });
  }
  navigation.addEventListener('navigate', keepThisDocument);
  onTestFinished(() => navigation.removeEventListener('navigate', keepThisDocument));
  return caught;
}
