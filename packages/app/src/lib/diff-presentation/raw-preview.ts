import { RAW_PREVIEW_CEILING, type RawPreview } from './protocol';

export function prepareRawPreview(
  before: string,
  after: string,
  scanLimit = Number.POSITIVE_INFINITY,
): RawPreview {
  let firstChange = 0;
  const commonLength = Math.min(before.length, after.length);
  while (
    firstChange < scanLimit &&
    firstChange < commonLength &&
    before[firstChange] === after[firstChange]
  )
    firstChange++;
  const changed =
    firstChange < scanLimit && (firstChange < before.length || firstChange < after.length);
  const start = changed ? Math.max(0, firstChange - 1000) : 0;
  return {
    before: before.slice(start, start + RAW_PREVIEW_CEILING),
    after: after.slice(start, start + RAW_PREVIEW_CEILING),
    nearFirstChange: changed,
    truncated:
      start > 0 ||
      start + RAW_PREVIEW_CEILING < before.length ||
      start + RAW_PREVIEW_CEILING < after.length,
  };
}
