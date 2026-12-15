import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type InspectableServer, pollUntil } from './test-harness';

export async function diskContent(
  server: Pick<InspectableServer, 'contentDir'>,
  documentPath: string,
  texts: readonly string[],
  read: (path: string) => string = (path) => readFileSync(path, 'utf-8'),
) {
  const path = join(server.contentDir, documentPath);
  let inspected: string | undefined;
  await pollUntil(
    () => {
      try {
        const bytes = read(path);
        inspected = bytes;
        return texts.every((text) => bytes.includes(text));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
        throw error;
      }
    },
    15_000,
    50,
    `${documentPath} to hold the typed text`,
  );
  if (inspected === undefined) throw new Error(`${documentPath} was not read`);
  return inspected;
}
