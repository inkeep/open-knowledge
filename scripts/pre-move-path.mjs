export const OK_ROOT_PATH = 'public/openknowledge';
const PRE_MOVE_ROOT_PATH = 'public/open-knowledge';

export function preMovePath(repoPath) {
  if (repoPath !== OK_ROOT_PATH && !repoPath.startsWith(`${OK_ROOT_PATH}/`)) return null;
  return `${PRE_MOVE_ROOT_PATH}${repoPath.slice(OK_ROOT_PATH.length)}`;
}
