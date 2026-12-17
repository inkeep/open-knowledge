import * as z from 'zod';
import { booleanQuery } from './boolean-query.ts';

export const INCLUDE_TOTAL_COUNT = 'includeTotalCount';

export const INCLUDE_TOTAL_COUNT_DESCRIPTION =
  'Include `totalCount` across all matching pages. Defaults to `false`.';

export const LIST_TOTAL_COUNT_DESCRIPTION =
  'Total matching your filters and permissions across all pages when `includeTotalCount=true`. Ignores `cursor` and `limit` and can change between requests.';

export const IncludeTotalCountSchema = booleanQuery
  .default(false)
  .meta({ description: INCLUDE_TOTAL_COUNT_DESCRIPTION });

export const ListTotalCountSchema = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .meta({ description: LIST_TOTAL_COUNT_DESCRIPTION });
