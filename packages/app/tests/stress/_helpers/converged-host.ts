import { expectedLocalHost } from './served-host.ts';

export function runsOnConvergedHost(): boolean {
  return expectedLocalHost(process.env) === 'store-backed';
}
