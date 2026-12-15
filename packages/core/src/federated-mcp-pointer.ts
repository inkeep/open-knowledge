import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { cloudFederatedMcpPointerPath } from './cloud-state-paths.ts';
import { cloudStateDirectoryMode } from './constants/openknowledge-user-home.ts';
import { atomicWriteFileSync } from './util/atomic-yaml-write.ts';

const pointerSchema = z.object({
  version: z.literal(1),
  resource: z.url(),
  issuer: z.url(),
  keyringService: z.string().min(1),
});

export type FederatedMcpPointer = Omit<z.infer<typeof pointerSchema>, 'version'>;

const RETIRED_SIGN_IN_SERVICE_PREFIX = 'open-knowledge-';

export function namesRetiredSignInService(
  pointer: Pick<FederatedMcpPointer, 'keyringService'>,
): boolean {
  return pointer.keyringService.startsWith(RETIRED_SIGN_IN_SERVICE_PREFIX);
}

export function writeFederatedMcpPointer(home: string, pointer: FederatedMcpPointer | null): void {
  const path = cloudFederatedMcpPointerPath(home);
  if (pointer === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(path), { home: home }),
  });
  atomicWriteFileSync(path, `${JSON.stringify({ version: 1, ...pointer }, null, 2)}\n`);
}

export function readFederatedMcpPointer(home: string): FederatedMcpPointer | undefined {
  try {
    const parsed = pointerSchema.safeParse(
      JSON.parse(readFileSync(cloudFederatedMcpPointerPath(home), 'utf-8')),
    );
    if (!parsed.success) return undefined;
    const { version: _version, ...pointer } = parsed.data;
    return namesRetiredSignInService(pointer) ? undefined : pointer;
  } catch {
    return undefined;
  }
}
