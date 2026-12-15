import type rangeParserTypes from 'range-parser';
import rangeParser from 'range-parser';

export const RANGE_UNSATISFIABLE = -1;
export const RANGE_MALFORMED = -2;

const SUFFIX_ONLY_RANGE = /^bytes=\s*-\s*(\d+)\s*$/i;

function wholeRepresentation(size: number): rangeParserTypes.Ranges {
  return Object.assign([{ start: 0, end: size - 1 }], { type: 'bytes' });
}

export function parseByteRangeHeader(
  size: number,
  header: string,
  options?: rangeParserTypes.Options,
): rangeParserTypes.Result | rangeParserTypes.Ranges {
  const parsed = rangeParser(size, header, options);
  if (parsed !== RANGE_UNSATISFIABLE || size <= 0) return parsed;
  const suffixLength = SUFFIX_ONLY_RANGE.exec(header)?.[1];
  if (suffixLength === undefined || Number(suffixLength) < size) return parsed;
  return wholeRepresentation(size);
}
