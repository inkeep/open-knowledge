import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, it } from 'vitest';
import { cloudOrigin, parseAccountLinks, workspaceSettingsUrl } from './account-links';
import { enterBrain, switchBrainScope } from './brain-scope';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

const VALID = {
  workspaceId: 'test-workspace',
  signOutUrl: '/auth/sign-out',
  loginUrl: '/login',
};

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://ok.example.com') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'test-workspace',
      brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud project',
  });
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

describe('parseAccountLinks', () => {
  it('keeps the workspace id beside the account auth paths', () => {
    expect(parseAccountLinks(VALID)).toEqual(VALID);
  });

  it.each([`/projects/${BRAIN_ID}`, '/local-stack/project-a'])(
    'rejects retired brain auth paths under %s',
    (prefix) => {
      const aliasLinks = {
        ...VALID,
        signOutUrl: `${prefix}/auth/sign-out`,
        loginUrl: `${prefix}/login`,
      };
      expect(parseAccountLinks(aliasLinks)).toBeNull();
    },
  );

  it('drops keys the payload adds beyond the account links', () => {
    expect(parseAccountLinks({ ...VALID, docsUrl: 'https://cp.example.com/docs' })).toEqual(VALID);
  });

  it.each([
    ['the field is absent', undefined],
    ['the field is null', null],
    ['the field is an array', [VALID]],
    ['the workspace id is empty', { ...VALID, workspaceId: '' }],
    ['the workspace id is missing', { signOutUrl: VALID.signOutUrl, loginUrl: VALID.loginUrl }],
    ['a link is not a string', { ...VALID, loginUrl: 42 }],
    ['the sign-out path is not advertised', { ...VALID, signOutUrl: '/sign-out' }],
    [
      'the login path is absolute',
      { ...VALID, loginUrl: 'https://attacker.example/projects/x/login' },
    ],
  ])('reports no account links when %s', (_case, account) => {
    expect(parseAccountLinks(account)).toBeNull();
  });
});

describe('account links resolve against the Cloud origin', () => {
  it('the web shell opens app addresses on its Cloud origin', () => {
    const windowLike = { location: { origin: 'https://cloud.example.com' } };
    expect(cloudOrigin(windowLike)).toBe('https://cloud.example.com');
    expect(workspaceSettingsUrl(VALID, 'billing', windowLike)).toBe(
      'https://cloud.example.com/~/workspaces/test-workspace/settings/billing',
    );
  });

  it('a desktop Cloud window opens app addresses on its Cloud origin', () => {
    showCloudBrain();
    const windowLike = { okDesktop: {}, location: { origin: 'http://127.0.0.1:5173' } };
    expect(cloudOrigin(windowLike)).toBe('https://ok.example.com');
    expect(workspaceSettingsUrl(VALID, 'billing', windowLike)).toBe(
      'https://ok.example.com/~/workspaces/test-workspace/settings/billing',
    );
  });

  it("a workspace's storage settings open at its by-id address", () => {
    expect(
      workspaceSettingsUrl({ ...VALID, workspaceId: 'ws/with space' }, 'storage', {
        location: { origin: 'https://cloud.example.com' },
      }),
    ).toBe('https://cloud.example.com/~/workspaces/ws%2Fwith%20space/settings/storage');
  });
});
