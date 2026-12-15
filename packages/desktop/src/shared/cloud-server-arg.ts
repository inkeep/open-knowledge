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
  const value = argv
    .find((arg) => arg.startsWith(CLOUD_SERVER_ARG_PREFIX))
    ?.slice(CLOUD_SERVER_ARG_PREFIX.length);
  return value === undefined ? undefined : canonicalCloudServer(value);
}
