import { stripVTControlCharacters } from 'node:util';
import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import {
  CloudAuthError,
  CloudKeyringReadError,
  CloudKeyringUnavailableError,
} from '@inkeep/openknowledge-core/cloud-auth';
import { EXIT, exitWith } from '../brain/generator/exit-codes.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import { UsageError } from '../brain/schema.ts';

export function printableCause(error: unknown): string {
  return stripVTControlCharacters(error instanceof Error ? error.message : String(error)).replace(
    /[\r\n]+/g,
    ' ',
  );
}

export function isCredentialStoreFailure(error: unknown): boolean {
  return (
    error instanceof CloudKeyringUnavailableError ||
    error instanceof CloudKeyringReadError ||
    /keychain|keyring|DBus|secret service|credential store/i.test(
      error instanceof Error ? error.message : String(error),
    )
  );
}

export function cloudCommandError(error: unknown): { message: string; exitCode: number } {
  if (error instanceof CloudAuthError) {
    if (error.code === 'sign-in-cancelled')
      return { message: 'Sign-in cancelled.', exitCode: EXIT.cancelled };
    if (error.code === 'sign-in-timeout')
      return {
        message: 'Browser sign-in timed out. Run the login command again when you are ready.',
        exitCode: EXIT.service,
      };
  }
  const printable = printableCause(error);
  if (error instanceof UsageError) return { message: printable, exitCode: EXIT.usage };
  if (error instanceof CloudKeyringUnavailableError)
    return {
      message: `Could not reach or load a system credential store, so this CLI cannot sign in on its own. While the ${brainCliProduct().productName} app is open and signed in, commands use its sign-in. To sign the CLI in without the app, start or install a credential store, such as a Secret Service on Linux. ${AGENT_ASKS_USER} Cause: ${printable}`,
      exitCode: EXIT.service,
    };
  if (isCredentialStoreFailure(error))
    return {
      message: `Could not access the system credential store. Unlock or start it, or make it available to this process, then try again. ${AGENT_ASKS_USER} Cause: ${printable}`,
      exitCode: EXIT.service,
    };
  if ((error as { code?: unknown }).code === 'ERR_INVALID_URL')
    return { message: 'The server address is not a valid URL.', exitCode: EXIT.usage };
  return { message: printable, exitCode: EXIT.service };
}

export async function cloudCommandAction(
  io: { readonly err: (text: string) => void },
  action: () => Promise<number>,
): Promise<void> {
  let code: number;
  try {
    code = await action();
  } catch (error) {
    const failure = cloudCommandError(error);
    io.err(`error: ${failure.message}\n`);
    code = failure.exitCode;
  }
  if (code !== EXIT.ok) throw exitWith(code);
}
