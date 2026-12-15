import {
  CloudAuthError,
  CloudKeyringReadError,
  CloudKeyringUnavailableError,
} from '@inkeep/openknowledge-core/cloud-auth';
import { describe, expect, it } from 'vitest';
import { cloudCommandError } from './command-error.ts';

describe('Cloud command failures', () => {
  it('treats cancellation as an interrupted command', () => {
    expect(
      cloudCommandError(new CloudAuthError('sign-in-cancelled', 'This sign-in was superseded.')),
    ).toEqual({ message: 'Sign-in cancelled.', exitCode: 130 });
  });

  it('explains browser timeouts without a stack trace', () => {
    const result = cloudCommandError(
      new CloudAuthError('sign-in-timeout', 'The browser sign-in was not completed in time.'),
    );
    expect(result.exitCode).toBe(69);
    expect(result.message).toContain('Run the login command again');
  });

  it.each([
    'A default keychain could not be found.',
    'Platform failure: DBus error: Failed to connect to socket',
    'Keyring unavailable',
  ])('explains credential storage failures and names the cause: %s', (message) => {
    expect(cloudCommandError(new Error(message))).toEqual({
      message: `Could not access the system credential store. Unlock or start it, or make it available to this process, then try again. An agent should ask the user to do this instead of running it. Cause: ${message}`,
      exitCode: 69,
    });
  });

  it('explains a credential store that fails a read, whatever its message, and names the cause', () => {
    expect(
      cloudCommandError(new CloudKeyringReadError(new Error('synthetic read failure'), true)),
    ).toEqual({
      message: expect.stringMatching(
        /^Could not access the system credential store\. .* Cause: synthetic read failure$/,
      ),
      exitCode: 69,
    });
  });

  it('explains a credential store the CLI cannot reach or load, and names the cause', () => {
    expect(
      cloudCommandError(
        new CloudKeyringUnavailableError(
          new Error(
            'zbus error: Failed to connect to address `unix:path=/run/user/0/bus`: No such file or directory (os error 2)',
          ),
        ),
      ),
    ).toEqual({
      message:
        'Could not reach or load a system credential store, so this CLI cannot sign in on its own. While the OpenKnowledge app is open and signed in, commands use its sign-in. To sign the CLI in without the app, start or install a credential store, such as a Secret Service on Linux. An agent should ask the user to do this instead of running it. Cause: zbus error: Failed to connect to address `unix:path=/run/user/0/bus`: No such file or directory (os error 2)',
      exitCode: 69,
    });
  });

  it.each([
    'No credential keyring loader is configured',
    'Platform failure: DBus error: Using X11 for dbus-daemon autolaunch was disabled at compile time, set your DBUS_SESSION_BUS_ADDRESS instead',
  ])(
    'names the cause of an unreachable credential store even when the cause names a keyring: %s',
    (cause) => {
      expect(
        cloudCommandError(new CloudKeyringUnavailableError(new Error(cause))).message,
      ).toContain(`Cause: ${cause}`);
    },
  );

  it('names a credential store cause without terminal escape sequences', () => {
    expect(
      cloudCommandError(
        new CloudKeyringUnavailableError(
          new Error('\u001b[31mNo session bus\u001b[0m\nos error 2'),
        ),
      ).message,
    ).toMatch(/ Cause: No session bus os error 2$/);
  });

  it('retains an unexpected failure message without terminal escape sequences', () => {
    expect(
      cloudCommandError(new Error('\u001b[31mUnexpected failure\u001b[0m\nTry again.')),
    ).toEqual({
      message: 'Unexpected failure Try again.',
      exitCode: 69,
    });
  });
});
