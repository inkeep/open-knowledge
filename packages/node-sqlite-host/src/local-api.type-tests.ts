import type { createHostLocalApi } from './local-api.ts';

type RequireTrue<T extends true> = T;
type Documents = NonNullable<Parameters<typeof createHostLocalApi>[0]['documents']>;

export type NoticeProviderRequired = RequireTrue<
  null extends Documents['docNotices'] ? false : true
>;
export type NoticeProviderDefined = RequireTrue<
  undefined extends Documents['docNotices'] ? false : true
>;
