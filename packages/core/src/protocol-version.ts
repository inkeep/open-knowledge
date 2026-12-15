export const PROTOCOL_VERSION = 2 as const;

export const FRAGMENT_FORMAT_VERSION = 2 as const;
export const CODE_BLOCK_COMMENT_FRAGMENT_FORMAT = 2;
export const COMMENT_THREAD_MARK_NAME = 'commentThread';

const FRAGMENT_FORMAT_NOTICE_PREFIX = 'ok-fragment-format:';

export function fragmentFormatNotice(version: number): string {
  return `${FRAGMENT_FORMAT_NOTICE_PREFIX}${version}`;
}

export function parseFragmentFormatNotice(payload: string): number | undefined {
  if (!payload.startsWith(FRAGMENT_FORMAT_NOTICE_PREFIX)) return undefined;
  const version = Number(payload.slice(FRAGMENT_FORMAT_NOTICE_PREFIX.length));
  return Number.isSafeInteger(version) &&
    payload === `${FRAGMENT_FORMAT_NOTICE_PREFIX}${version}` &&
    version > 0
    ? version
    : undefined;
}
