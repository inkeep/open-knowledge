import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { expect, test } from 'vitest';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';

const DATABASE = 'public-api-cleanup';
const ELEMENT = 'rendered-by-the-failing-test';

function openDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(name, 1);
    opening.onsuccess = () => {
      opening.result.close();
      resolve();
    };
    opening.onerror = () => reject(opening.error);
  });
}

async function databaseNames(): Promise<(string | undefined)[]> {
  return (await indexedDB.databases()).map(({ name }) => name);
}

test('renders, opens a database and requests an outside host, then leaves a public API request unanswered', async () => {
  installSettingsApi();
  render(createElement('div', { 'data-testid': ELEMENT }));
  await openDatabase(DATABASE);
  const outside = await fetch('https://network-guard.example/data.json').then(
    () => 'answered',
    () => 'blocked',
  );
  const counts = await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true');
  expect({
    rendered: screen.queryByTestId(ELEMENT) !== null,
    databaseOpen: (await databaseNames()).includes(DATABASE),
    outside,
    counts: counts.status,
  }).toEqual({ rendered: true, databaseOpen: true, outside: 'blocked', counts: 501 });
});

test('runs after it and finds nothing that test left', async () => {
  expect({
    rendered: document.querySelector(`[data-testid="${ELEMENT}"]`) !== null,
    databaseOpen: (await databaseNames()).includes(DATABASE),
  }).toEqual({ rendered: false, databaseOpen: false });
});
