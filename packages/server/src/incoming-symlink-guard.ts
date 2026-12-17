import {
  OK_MACHINE_LOCAL_ROOT_DIRS,
  OK_MACHINE_LOCAL_ROOT_FILES,
  OK_USER_HOME_CREDENTIAL_FILES,
  RESERVED_CONFIG_SEGMENTS,
} from '@inkeep/openknowledge-core';
import {
  foldName,
  foldNameAsResolved,
  foldPath,
  isGitDirName,
  type ResolvedName,
  shortNamePattern,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  internalHomeId,
  PROTECTED_DESKTOP_PRODUCTS,
} from '@inkeep/openknowledge-core/constants/product';

const CONFIG_DIR_NAMES: ReadonlySet<string> = new Set(
  [
    ...RESERVED_CONFIG_SEGMENTS,
    ...PROTECTED_DESKTOP_PRODUCTS.flatMap(({ userHomeDirName, retiredUserHomeDirNames }) => [
      userHomeDirName,
      ...retiredUserHomeDirNames,
    ]),
  ].map(foldName),
);
const MACHINE_LOCAL_NAMES: ReadonlySet<string> = new Set(
  [
    ...OK_MACHINE_LOCAL_ROOT_DIRS,
    ...OK_MACHINE_LOCAL_ROOT_FILES,
    ...OK_USER_HOME_CREDENTIAL_FILES,
  ].map(foldName),
);

const CONFIG_DIR_SHORT_NAME = shortNamePattern(CONFIG_DIR_NAMES);

function isConfigDirName(folded: string): boolean {
  return (
    CONFIG_DIR_NAMES.has(folded) ||
    internalHomeId(folded) !== undefined ||
    CONFIG_DIR_SHORT_NAME.test(folded)
  );
}

function privateStateIndex(resolved: readonly ResolvedName[]): number {
  return resolved.findIndex(
    (segment, index) =>
      isGitDirName(segment) ||
      (isConfigDirName(segment) &&
        (index === resolved.length - 1 || MACHINE_LOCAL_NAMES.has(resolved[index + 1] ?? ''))),
  );
}

export function symlinkReachesPrivateState(lexicalRel: string, canonicalRel: string): boolean {
  const lexical = foldPath(lexicalRel).split('/');
  const canonical = foldPath(canonicalRel).split('/');
  if (lexical.join('/') === canonical.join('/')) return false;
  const index = privateStateIndex(canonicalRel.split('/').map(foldNameAsResolved));
  if (index < 0) return false;
  const last = canonical.length - 1;
  const spelledFolderConfigDir =
    index === last &&
    isConfigDirName(canonical[last] ?? '') &&
    lexical[lexical.length - 1] === canonical[last];
  return !spelledFolderConfigDir;
}
