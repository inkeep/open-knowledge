import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWriteFileSync } from '../util/atomic-yaml-write.ts';
import type { CloudCredentialPersistence } from './credential-store.ts';
import {
  CloudCredentialPersistenceCorruptError,
  CloudCredentialPersistencePendingError,
} from './errors.ts';

const SAVED_SIGN_IN = 'saved:';

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function credentialPersistence(
  directory: string,
  service: string,
): CloudCredentialPersistence {
  const pathFor = (account: string) => join(directory, digest(`${service}\0${account}`));
  const write = (account: string, entry: string) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(pathFor(account), entry, { mode: 0o600, flush: true });
  };
  return {
    record(account: string, value: string | null): void {
      write(account, value === null ? 'cleared' : digest(value));
    },
    recordSavedSignIn(account: string, value: string): void {
      write(account, `${SAVED_SIGN_IN}${digest(value)}`);
    },
    read(account) {
      try {
        const value = readFileSync(pathFor(account), 'utf8');
        if (value === 'cleared') return { kind: 'cleared' };
        const savedSignIn = value.startsWith(SAVED_SIGN_IN);
        const recorded = savedSignIn ? value.slice(SAVED_SIGN_IN.length) : value;
        if (/^[a-f0-9]{64}$/.test(recorded))
          return { kind: 'expected', digest: recorded, savedSignIn };
        throw new CloudCredentialPersistenceCorruptError();
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return { kind: 'absent' };
        throw error;
      }
    },
    verify(expected, value) {
      if (expected.kind === 'expected' && (value === null || digest(value) !== expected.digest))
        throw new CloudCredentialPersistencePendingError();
    },
  };
}
