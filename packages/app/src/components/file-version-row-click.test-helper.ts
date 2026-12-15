import { screen } from '@testing-library/react';
import { expect } from 'vitest';
import { page } from 'vitest/browser';

const { setTimeout: realSetTimeout } = globalThis;
const ROW_WAIT_INTERVAL_MS = 50;
const ROW_WAIT_ATTEMPTS = 20;

function versionRow(version: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-version="${version}"] [data-testid="file-version-row"]`,
  );
}

async function waitForVersionRow(version: string): Promise<HTMLElement> {
  for (let attempt = 0; attempt < ROW_WAIT_ATTEMPTS; attempt += 1) {
    const row = versionRow(version);
    if (row !== null) return row;
    await new Promise<void>((resolve) => realSetTimeout(resolve, ROW_WAIT_INTERVAL_MS));
  }
  throw new Error(`no row for ${version}`);
}

export async function clickFileVersionRow(version: string): Promise<void> {
  const row = await waitForVersionRow(version);
  const control = page
    .getByTestId('file-version-row')
    .nth(screen.getAllByTestId('file-version-row').indexOf(row));
  expect(control.element()).toBe(row);
  await control.click();
}
