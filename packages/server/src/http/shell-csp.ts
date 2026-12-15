import type { Stats } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { createAppShellPolicies } from '@inkeep/openknowledge-core/server';

export function createShellHeaderSetter(distDir: string) {
  const policyFor = createAppShellPolicies(distDir);
  return (res: ServerResponse, _pathname: string, _stats: Stats, file: string): void => {
    const policy = policyFor(file);
    if (policy !== undefined) res.setHeader('Content-Security-Policy', policy);
  };
}
