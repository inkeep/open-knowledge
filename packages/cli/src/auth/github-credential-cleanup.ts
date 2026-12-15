import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentDesktopProduct, OK_USER_HOME_AUTH_FILE } from '@inkeep/openknowledge-core';
import { atomicWriteFileSync, openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';

const KEYRING_ENTRY_OPTIONS = { linux: { store: 'secret-service' } } as const;

export interface ClearTokenResult {
  touched: Array<'keychain' | 'file'>;
  keychainError?: string;
  keychainServices?: string[];
  keychainOperation?: 'load' | 'open' | 'read' | 'delete';
}

function readAuthFile(authFile: string): Record<string, unknown> {
  if (!existsSync(authFile)) return {};
  try {
    const parsed: unknown = yamlParse(readFileSync(authFile, 'utf-8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function clearFromAuthFile(host: string, authFile: string): boolean {
  const entries = readAuthFile(authFile);
  if (entries[host] == null) return false;
  delete entries[host];
  atomicWriteFileSync(authFile, yamlStringify(entries), { mode: 0o600 });
  return true;
}

function errorName(e: unknown, fallback: string): string {
  return e instanceof Error ? e.name : fallback;
}

export interface ClearHostSignInResult {
  removed: number;
  keychainError?: string;
}

export async function clearHostSignInCredentials(
  service: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ClearHostSignInResult> {
  let removed = 0;
  let keychainError: string | undefined;
  let keyring: typeof import('@napi-rs/keyring');
  try {
    keyring = await import('@napi-rs/keyring');
  } catch (e) {
    return { removed: 0, keychainError: errorName(e, 'load-error') };
  }
  let accounts: readonly string[];
  try {
    if (platform === 'darwin') {
      const { listKeyringAccounts } = await import('../native/native-config-static.ts');
      accounts = listKeyringAccounts(service);
    } else {
      accounts = (await keyring.findCredentialsAsync(service)).map((entry) => entry.account);
    }
  } catch (e) {
    return { removed: 0, keychainError: errorName(e, 'list-error') };
  }
  for (const account of accounts) {
    try {
      if (new keyring.Entry(service, account, KEYRING_ENTRY_OPTIONS).deletePassword()) removed += 1;
    } catch (e) {
      keychainError ??= errorName(e, 'delete-error');
    }
  }
  return { removed, keychainError };
}

export async function clearTokenFromAllBackends(
  host: string,
  authFile: string = join(openKnowledgeUserHomeDir(), OK_USER_HOME_AUTH_FILE),
): Promise<ClearTokenResult> {
  const touched: ClearTokenResult['touched'] = [];
  if (clearFromAuthFile(host, authFile)) touched.push('file');

  const { keyringService, retiredKeyringServices } = currentDesktopProduct();
  const services = [keyringService, ...retiredKeyringServices];
  let keyring: typeof import('@napi-rs/keyring');
  try {
    keyring = await import('@napi-rs/keyring');
  } catch (e) {
    return {
      touched,
      keychainError: errorName(e, 'load-error'),
      keychainServices: services,
      keychainOperation: 'load',
    };
  }

  let failure: Pick<ClearTokenResult, 'keychainError' | 'keychainOperation'> | undefined;
  const failedServices: string[] = [];
  for (const service of services) {
    let operation: ClearTokenResult['keychainOperation'] = 'open';
    try {
      const entry = new keyring.Entry(service, host, KEYRING_ENTRY_OPTIONS);
      if (service === keyringService) {
        operation = 'read';
        if (entry.getPassword() == null) continue;
      }
      operation = 'delete';
      if (entry.deletePassword() && !touched.includes('keychain')) touched.push('keychain');
    } catch (e) {
      failedServices.push(service);
      if (failure === undefined || (failure.keychainOperation === 'open' && operation !== 'open')) {
        failure = {
          keychainError: errorName(e, `${operation}-error`),
          keychainOperation: operation,
        };
      }
    }
  }

  return failure ? { touched, ...failure, keychainServices: failedServices } : { touched };
}
