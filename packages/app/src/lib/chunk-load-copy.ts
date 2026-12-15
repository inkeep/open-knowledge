import { t } from '@lingui/core/macro';

export function chunkLoadCopy(): { title: string; summary: string } {
  return {
    title: t`Couldn't load part of the app`,
    summary: t`A newer version may have been deployed since this tab opened.`,
  };
}
