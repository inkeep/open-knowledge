import { acquireServerLock, markServerLockDraining, releaseServerLock } from '../server-lock.ts';
import type { Lease, LeaseHandle } from './providers.ts';

export interface LocalLeaseInit {
  port: number;
  url?: string;
  readonly brainId?: string;
  worktreeRoot: string;
  kind?: 'interactive' | 'mcp-spawned';
  capabilities?: string[];
}

export interface LocalLeaseOptions {
  readonly lockDir: string;
  readonly init: LocalLeaseInit;
}

class LocalLeaseHandle implements LeaseHandle {
  private readonly lockDir: string;

  constructor(lockDir: string) {
    this.lockDir = lockDir;
  }

  markDraining(): Promise<void> {
    markServerLockDraining(this.lockDir);
    return Promise.resolve();
  }

  release(): Promise<void> {
    releaseServerLock(this.lockDir, { deferUnlinkToExit: true });
    return Promise.resolve();
  }
}

export class LocalLease implements Lease {
  private readonly lockDir: string;
  private readonly init: LocalLeaseInit;

  constructor(options: LocalLeaseOptions) {
    this.lockDir = options.lockDir;
    this.init = options.init;
  }

  acquire(): Promise<LeaseHandle> {
    acquireServerLock(this.lockDir, this.init);
    return Promise.resolve(new LocalLeaseHandle(this.lockDir));
  }
}

export function withLocalDiscoveryLease(storage: Lease, discovery: Lease): Lease {
  return {
    acquire() {
      return discovery.acquire().then(async (local) => {
        let canonical: LeaseHandle;
        try {
          canonical = await storage.acquire();
        } catch (error) {
          await local.release();
          throw error;
        }
        return {
          async markDraining() {
            try {
              await canonical.markDraining();
            } finally {
              await local.markDraining();
            }
          },
          async release() {
            try {
              await canonical.release();
            } finally {
              await local.release();
            }
          },
        };
      });
    },
  };
}
