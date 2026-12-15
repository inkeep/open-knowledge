import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, relative, sep } from 'node:path';

function checkoutPath(file: string, workspace: string | undefined) {
  if (!workspace) return undefined;
  const path = relative(workspace, file);
  if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) return undefined;
  return path.split(sep).join('/');
}

export function timerRepairWarning(
  repair: { previous: string; successor: string; keys: readonly string[] },
  env: NodeJS.ProcessEnv,
) {
  const previous = checkoutPath(repair.previous, env.GITHUB_WORKSPACE);
  const message = JSON.stringify({
    previous: previous ?? basename(repair.previous),
    successor: checkoutPath(repair.successor, env.GITHUB_WORKSPACE) ?? basename(repair.successor),
    keys: repair.keys,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    occurrence: randomUUID(),
  });
  const file =
    previous === undefined ? '' : `file=${previous.replace(/[%\r\n:,]/g, encodeURIComponent)},`;
  const annotation = `\n::warning ${file}title=Shared worker timer repair::OK_TIMER_REPAIR_V1 ${message.replaceAll('%', '%25')}\n`;
  return { annotation, message };
}
