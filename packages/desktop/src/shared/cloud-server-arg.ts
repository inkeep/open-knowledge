import type { CloudServer } from '@inkeep/openknowledge-core/names';

const CLOUD_SERVER_ARG_PREFIX = '--ok-cloud-server=';

function canonicalCloudServer(value: string): CloudServer | undefined {
  const url = URL.parse(value);
  return url !== null &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.origin === value
    ? (value as CloudServer)
    : undefined;
}

export function cloudServerArg(server: CloudServer): string {
  return `${CLOUD_SERVER_ARG_PREFIX}${server}`;
}

export function cloudServerOf(argv: readonly string[]): CloudServer | undefined {
  const servers = argv.filter((arg) => arg.startsWith(CLOUD_SERVER_ARG_PREFIX));
  return servers.length === 1
    ? canonicalCloudServer(servers[0].slice(CLOUD_SERVER_ARG_PREFIX.length))
    : undefined;
}

export function windowPolicy(argv: readonly string[]) {
  const modes = argv.filter((arg) => /^--ok-cloud-(device|server)(=|$)/.test(arg));
  const updates = argv.filter((arg) => /^--ok-update-eligibility(=|$)/.test(arg));
  const cloudServer = modes[0] === '--ok-cloud-device=1' ? null : cloudServerOf(modes);
  if (modes.length !== 1 || cloudServer === undefined)
    throw new Error("A desktop window was opened without the app's Cloud server.");
  const updateEligibility = updates[0]?.slice('--ok-update-eligibility='.length);
  if (
    updates.length !== 1 ||
    (updateEligibility !== 'self-managed' && updateEligibility !== 'vendor')
  )
    throw new Error('Invalid update eligibility for this window.');
  return { cloudServer, updateEligibility } as const;
}
