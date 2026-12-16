import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  getBugReportSkipReview,
  isInkeepEmail,
  setBugReportSkipReview,
  subscribeBugReportSkipReview,
} from './bug-report-skip-review';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from './page-account';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const KEY_USR_1 = `ok@${ENCODED_SERVER}/a/usr_1:bug-report-skip-review-v1`;
const KEY_USR_12 = `ok@${ENCODED_SERVER}/a/usr_12:bug-report-skip-review-v1`;

function signInAs(accountId: string): void {
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function showCloudBrainSignedInAs(accountId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Field notes',
  });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    role: 'editor',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

function leaveBrain(): void {
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
}

const frames: HTMLIFrameElement[] = [];

function anotherWindow(): Window {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  const view = frame.contentWindow;
  if (view === null) throw new Error('the second window did not open');
  return view;
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
  resetPageAccountForTests();
  leaveBrain();
  localStorage.clear();
});

describe('isInkeepEmail', () => {
  test('matches inkeep.com emails case-insensitively and ignores outer whitespace', () => {
    expect(isInkeepEmail('taylor@inkeep.com')).toBe(true);
    expect(isInkeepEmail('Taylor+bug@Inkeep.COM')).toBe(true);
    expect(isInkeepEmail('  taylor@inkeep.com  ')).toBe(true);
  });

  test('rejects missing, malformed, subdomain, and lookalike addresses', () => {
    expect(isInkeepEmail(null)).toBe(false);
    expect(isInkeepEmail('')).toBe(false);
    expect(isInkeepEmail('@inkeep.com')).toBe(false);
    expect(isInkeepEmail('taylor@example.com')).toBe(false);
    expect(isInkeepEmail('taylor@notinkeep.com')).toBe(false);
    expect(isInkeepEmail('taylor@sub.inkeep.com')).toBe(false);
    expect(isInkeepEmail('taylor@inkeep.com.evil.test')).toBe(false);
    expect(isInkeepEmail('a@b@inkeep.com')).toBe(false);
    expect(isInkeepEmail('tay lor@inkeep.com')).toBe(false);
  });
});

describe('bug-report skip-review preference store', () => {
  test('defaults to false and writes nothing while signed out', () => {
    expect(getBugReportSkipReview()).toBe(false);

    setBugReportSkipReview(true);
    expect(getBugReportSkipReview()).toBe(false);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  test('persists under the signed-in account key and removes the key when unchecked', () => {
    signInAs('usr_1');
    expect(getBugReportSkipReview()).toBe(false);

    setBugReportSkipReview(true);
    expect(getBugReportSkipReview()).toBe(true);
    expect(Object.keys(localStorage)).toEqual([KEY_USR_1]);
    expect(localStorage.getItem(KEY_USR_1)).toBe('true');

    setBugReportSkipReview(false);
    expect(getBugReportSkipReview()).toBe(false);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  test('isolates preferences across accounts including prefix-sharing ids', () => {
    signInAs('usr_12');
    setBugReportSkipReview(true);
    expect(getBugReportSkipReview()).toBe(true);

    signInAs('usr_1');
    expect(getBugReportSkipReview()).toBe(false);
  });

  test('treats non-true stored values as false', () => {
    signInAs('usr_1');
    localStorage.setItem(KEY_USR_1, 'yes');
    expect(getBugReportSkipReview()).toBe(false);

    localStorage.setItem(KEY_USR_1, 'false');
    expect(getBugReportSkipReview()).toBe(false);
  });

  test("ignores writes and reads false when the page account and shown Cloud brain's account disagree", () => {
    signInAs('usr_1');
    setBugReportSkipReview(true);

    showCloudBrainSignedInAs('usr_12');
    expect(getBugReportSkipReview()).toBe(false);
    setBugReportSkipReview(true);
    expect(Object.keys(localStorage)).toEqual([KEY_USR_1]);
  });

  test('notifies subscribers on cross-window storage updates and account switches, and stops after unsubscribe', async () => {
    signInAs('usr_1');
    const heard = vi.fn();
    const unsubscribe = subscribeBugReportSkipReview(heard);
    const delivered: string[] = [];
    const witness = (event: StorageEvent) => {
      if (event.key !== null) delivered.push(event.key);
    };
    window.addEventListener('storage', witness);
    const other = anotherWindow();

    other.localStorage.setItem(KEY_USR_12, 'true');
    other.localStorage.setItem(KEY_USR_1, 'true');
    await vi.waitFor(() => expect(delivered).toEqual([KEY_USR_12, KEY_USR_1]));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(getBugReportSkipReview()).toBe(true);

    heard.mockClear();
    signInAs('usr_12');
    expect(heard).toHaveBeenCalled();
    expect(getBugReportSkipReview()).toBe(true);

    heard.mockClear();
    other.localStorage.removeItem(KEY_USR_12);
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    expect(getBugReportSkipReview()).toBe(false);

    heard.mockClear();
    unsubscribe();

    other.localStorage.setItem(KEY_USR_12, 'true');
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    signInAs('usr_1');
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener('storage', witness);
  });
});
