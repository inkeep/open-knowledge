import { BRAIN_ID_QUERY_PARAM } from '@inkeep/openknowledge-core/public-api';
import type { Page, Response } from '@playwright/test';
import { escapeRegExp } from './regexp.ts';

const NAMED_BRAIN_QUERY = String.raw`\?${escapeRegExp(BRAIN_ID_QUERY_PARAM)}=[^&#?]+(?:&v=[^&#?]+)?`;

export function assetPathOf(src: string): string {
  return src.replace(new RegExp(`${NAMED_BRAIN_QUERY}$`), '');
}

export function assetSrcPattern(path: string): RegExp {
  return new RegExp(`${escapeRegExp(path)}${NAMED_BRAIN_QUERY}$`);
}

const UPLOAD_COMPLETE = /\/v1\/brains\/[^/]+\/uploads\/[^/]+\/complete$/;

export function uploadStored(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) => UPLOAD_COMPLETE.test(new URL(response.url()).pathname) && response.ok(),
  );
}
