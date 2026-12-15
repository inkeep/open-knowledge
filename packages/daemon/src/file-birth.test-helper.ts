import { chmod, stat } from 'node:fs/promises';

export async function changeAfterBirth(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { birthtimeNs, ctimeNs, mode } = await stat(path, { bigint: true });
    if (birthtimeNs > 0n && birthtimeNs < ctimeNs) return;
    await chmod(path, Number(mode & 0o7777n));
  }
  throw new Error(`${path} showed no birth time earlier than its last change within 5s`);
}
