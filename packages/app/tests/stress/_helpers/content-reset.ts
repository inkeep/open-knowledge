import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BrainListingError, readListedDocumentNames } from '../../brain-listing.test-helper.ts';
import { REQUIRED_FIXTURE_DOC_NAMES, REQUIRED_FIXTURE_ENTRY_NAMES } from './fixtures.ts';

async function deletePathIfExists(
  baseURL: string,
  kind: 'file' | 'folder',
  path: string,
): Promise<void> {
  const res = await fetch(`${baseURL}/api/delete-path`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, path }),
  });
  if (res.ok || res.status === 404) return;
  throw new Error(`delete-path failed for ${kind}:${path}: ${res.status} ${await res.text()}`);
}

async function removeEntriesOutside(
  baseURL: string,
  contentDir: string,
  folder: string,
  preserved: ReadonlySet<string>,
): Promise<void> {
  for (const entry of readdirSync(join(contentDir, folder), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (preserved.has(entry.name)) continue;
    const path = folder === '' ? entry.name : `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      await deletePathIfExists(baseURL, 'folder', path);
      continue;
    }
    const docName = path.replace(/\.(md|mdx)$/i, '');
    if (docName !== path) {
      await deletePathIfExists(baseURL, 'file', docName);
      continue;
    }
    rmSync(join(contentDir, path), { recursive: true, force: true });
  }
}

export async function resetContentToFixtureBaseline(
  baseURL: string,
  contentDir: string,
): Promise<void> {
  const preserved = new Set<string>(REQUIRED_FIXTURE_ENTRY_NAMES);
  await removeEntriesOutside(baseURL, contentDir, '', preserved);
  for (const docName of await listedDocNames(baseURL)) {
    if (docName.startsWith('.')) continue;
    if (preserved.has(`${docName}.md`) || preserved.has(docName.split('/')[0] ?? '')) continue;
    await deletePathIfExists(baseURL, 'file', docName);
  }
}

export async function resetFixtureFolders(baseURL: string, contentDir: string): Promise<void> {
  const preservedByFolder = new Map<string, Set<string>>();
  for (const docName of REQUIRED_FIXTURE_DOC_NAMES) {
    const slash = docName.lastIndexOf('/');
    if (slash === -1) continue;
    const folder = docName.slice(0, slash);
    const preserved = preservedByFolder.get(folder) ?? new Set<string>();
    preserved.add(`${docName.slice(slash + 1)}.md`);
    preservedByFolder.set(folder, preserved);
  }
  for (const [folder, preserved] of preservedByFolder) {
    await removeEntriesOutside(baseURL, contentDir, folder, preserved);
  }
}

async function listedDocNames(baseURL: string): Promise<string[]> {
  try {
    return await readListedDocumentNames(baseURL);
  } catch (error) {
    if (error instanceof BrainListingError) return [];
    throw error;
  }
}
