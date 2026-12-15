declare const __OK_BUILD_SHA__: string | undefined;

export const DESKTOP_BUILD_SHA: string | null =
  typeof __OK_BUILD_SHA__ === 'string' && __OK_BUILD_SHA__ !== '' ? __OK_BUILD_SHA__ : null;
