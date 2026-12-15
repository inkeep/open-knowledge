import { existsSync } from 'node:fs';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { LOCK_FILE_ACCESS_REMEDY, resolveLockDir } from '@inkeep/openknowledge-server';
import { endProcessAdvice } from '../end-process-advice.ts';
import {
  describeForeignHostRemedy,
  describeForeignOwner,
  describeLockOwnershipRefusal,
  describeUnconfirmedHolder,
  describeUnconfirmedHolderLockRemoval,
  inspectLock,
  type LockState,
  unconfirmedLockHolder,
} from '../lock-state.ts';
import type { CheckContext, CheckDefinition, CheckResult } from './types.ts';

interface ServerLockCheckDeps {
  inspect?: (lockDir: string) => LockState;
}

const STALE_LOCK_REMEDY =
  "Nothing to do: the brain's server replaces a stale lock when it next starts.";

export function makeServerLockCheck(deps: ServerLockCheckDeps = {}): CheckDefinition {
  const inspect = deps.inspect ?? ((dir) => inspectLock(dir, 'server'));
  return {
    name: 'server-lock',
    run: async (ctx: CheckContext): Promise<CheckResult> => {
      const lockDir = resolveLockDir(ctx.cwd);
      if (!existsSync(lockDir)) {
        return {
          name: 'server-lock',
          status: 'pass',
          summary: `no server lock (no \`${OPENKNOWLEDGE_DIR}/local/\` yet)`,
        };
      }
      const state = inspect(lockDir);
      switch (state.status) {
        case 'missing':
          return {
            name: 'server-lock',
            status: 'pass',
            summary: 'no server holding the lock',
          };
        case 'alive': {
          const holder = unconfirmedLockHolder(state);
          if (holder !== undefined) {
            return {
              name: 'server-lock',
              status: 'fail',
              summary: `server lock held by pid ${holder.pid} on this host, whose identity is unconfirmed`,
              remediation: `${describeUnconfirmedHolder(holder)} ${describeUnconfirmedHolderLockRemoval(holder.lockPath)}`,
              detail: `lockPath: ${holder.lockPath}; port: ${state.lock.port}; started: ${state.lock.startedAt}; identityCause: ${holder.cause}`,
            };
          }
          return {
            name: 'server-lock',
            status: 'fail',
            summary: `server lock held by pid ${state.lock.pid} on this host`,
            remediation: `Stop the other OpenKnowledge process. ${endProcessAdvice(state.lock.pid)}`,
            detail: `lockPath: ${state.lockPath}; port: ${state.lock.port}; started: ${state.lock.startedAt}`,
          };
        }
        case 'unverified-owner':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `unverified owner; recorded pid ${state.pid} is alive locally`,
            remediation: describeLockOwnershipRefusal(state),
            detail: `lockPath: ${state.lockPath}; pid: ${state.pid}`,
          };
        case 'foreign-host':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `server lock ${describeForeignOwner(state.lock)}`,
            remediation: describeForeignHostRemedy(state),
            detail: `lockPath: ${state.lockPath}; pid: ${state.lock.pid}`,
          };
        case 'dead-pid':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `stale lock for non-existent pid ${state.lock.pid}`,
            remediation: STALE_LOCK_REMEDY,
            detail: `lockPath: ${state.lockPath}`,
          };
        case 'reused-pid':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `stale lock; recorded pid ${state.lock.pid} now belongs to another process`,
            remediation: STALE_LOCK_REMEDY,
            detail: `lockPath: ${state.lockPath}`,
          };
        case 'read-error':
          return {
            name: 'server-lock',
            status: 'fail',
            summary: 'server.lock could not be read',
            remediation: LOCK_FILE_ACCESS_REMEDY,
            detail: `${state.lockPath}: ${state.error}`,
          };
        case 'corrupt':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: 'server.lock is corrupt (unparseable or invalid pid)',
            remediation: `Delete ${state.lockPath} and rerun.`,
          };
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }
    },
  };
}
