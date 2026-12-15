import pkgJson from '../package.json' with { type: 'json' };

export const NPM_PACKAGE = pkgJson.name;

export const PRE_RENAME_NPM_PACKAGE = '@inkeep/open-knowledge';

export const NPM_PACKAGES: readonly string[] = [NPM_PACKAGE, PRE_RENAME_NPM_PACKAGE];
