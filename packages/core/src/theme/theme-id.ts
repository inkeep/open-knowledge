const THEME_ID_MAX_LENGTH = 32;

export const THEME_ID_PATTERN = new RegExp(`^[a-z0-9-]{1,${THEME_ID_MAX_LENGTH}}$`);

export const SAVED_THEME_ID_PREFIX = 'saved-';

export const SAVED_THEME_STEM_MAX_LENGTH = THEME_ID_MAX_LENGTH - SAVED_THEME_ID_PREFIX.length;

export const SAVED_THEME_ID_PATTERN = new RegExp(
  `^${SAVED_THEME_ID_PREFIX}[a-z0-9-]{1,${SAVED_THEME_STEM_MAX_LENGTH}}$`,
);
