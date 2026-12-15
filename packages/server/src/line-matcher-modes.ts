export const LINE_MATCHER_MODES = ['off', 'shadow', 'on'] as const;
export type LineMatcherMode = (typeof LINE_MATCHER_MODES)[number];
