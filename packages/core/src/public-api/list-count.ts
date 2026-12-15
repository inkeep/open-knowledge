import * as z from 'zod';
import { booleanQuery } from './boolean-query.ts';

export const INCLUDE_TOTAL_COUNT = 'includeTotalCount';

export const INCLUDE_TOTAL_COUNT_DESCRIPTION =
  'Set to `true` to include the total number of matching items across all pages. Defaults to `false`.';

export const LIST_TOTAL_COUNT_DESCRIPTION =
  'Total items matching the current filters and permissions across all pages. Returned with `includeTotalCount=true`. The count ignores `cursor` and `limit` and can change between requests.';

export const IncludeTotalCountSchema = booleanQuery
  .default(false)
  .meta({ description: INCLUDE_TOTAL_COUNT_DESCRIPTION });

export const ListTotalCountSchema = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .meta({ description: LIST_TOTAL_COUNT_DESCRIPTION });
