import { describe, expect, test } from 'vitest';
import { LandingRequestSchema, WindowTargetSchema } from './landing.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const CLOUD_BRAIN = { host: 'cloud', server: 'https://app.example', brainId: BRAIN_ID };
const LOCAL_BRAIN = { host: 'device', brainId: BRAIN_ID };
const WORKSPACE = {
  host: 'cloud',
  account: { server: 'https://app.example', accountId: 'usr_k3v9x2m4q8w1' },
  workspaceId: 'wsp_1',
};

describe('a target main hands a window', () => {
  test.each([
    { kind: 'brain', brain: LOCAL_BRAIN },
    {
      kind: 'brain',
      brain: CLOUD_BRAIN,
      destination: { kind: 'doc', path: 'plans/q3.md', anchor: 'risks' },
    },
    { kind: 'brain', brain: LOCAL_BRAIN, destination: { kind: 'folder', folder: 'plans' } },
    { kind: 'brain', brain: CLOUD_BRAIN, destination: { kind: 'thread', thread: 'thr_1' } },
    {
      kind: 'brain',
      brain: LOCAL_BRAIN,
      destination: { kind: 'agent-session', agentSession: 'a1' },
    },
    { kind: 'brain', brain: CLOUD_BRAIN, destination: { kind: 'folder-sync' } },
    {
      kind: 'notice',
      account: { server: 'https://app.example', accountId: 'usr_k3v9x2m4q8w1' },
      workspaceId: 'wsp_1',
      brainId: BRAIN_ID,
      subject: { kind: 'comment_thread', id: 'thr_1' },
    },
    {
      kind: 'notice',
      account: { server: 'https://app.example', accountId: 'usr_k3v9x2m4q8w1' },
      workspaceId: 'wsp_1',
      brainId: null,
      subject: { kind: 'invitation', id: 'inv_1' },
    },
    { kind: 'this-mac-home', arrival: { kind: 'migrate-projects' } },
    { kind: 'this-mac-home', arrival: { kind: 'folder-not-a-brain', folder: '/Users/someone/x' } },
    {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-needs-sign-in', folder: '/Users/someone/x', brain: CLOUD_BRAIN },
    },
  ])('admits a $kind target', (target) => {
    expect(WindowTargetSchema.safeParse(target).success).toBe(true);
  });

  test('a notice names a subject the bell knows', () => {
    expect(
      WindowTargetSchema.safeParse({
        kind: 'notice',
        account: { server: 'https://app.example', accountId: 'usr_k3v9x2m4q8w1' },
        workspaceId: 'wsp_1',
        brainId: null,
        subject: { kind: 'billing', id: 'b1' },
      }).success,
    ).toBe(false);
  });

  test('the arrival for a signed-out person names the Cloud brain to open after sign-in', () => {
    expect(
      WindowTargetSchema.safeParse({
        kind: 'this-mac-home',
        arrival: { kind: 'folder-needs-sign-in', folder: '/Users/someone/x' },
      }).success,
    ).toBe(false);
  });

  test('the arrival for a folder that could not be read names the folder', () => {
    const target = {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-unreadable', folder: '/Users/someone/x' },
    };

    expect(WindowTargetSchema.parse(target)).toEqual(target);
  });

  test.each([
    ['without its folder', { kind: 'folder-unreadable' }],
    ['with an empty folder', { kind: 'folder-unreadable', folder: '' }],
  ])('refuses an unreadable-folder arrival %s', (_case, arrival) => {
    expect(WindowTargetSchema.safeParse({ kind: 'this-mac-home', arrival }).success).toBe(false);
  });

  test.each([
    ['This Mac', { host: 'device' }],
    ['an account’s workspace', WORKSPACE],
  ])('a window on the Home of %s keeps the place main named', (_place, place) => {
    expect(WindowTargetSchema.parse({ kind: 'home', place })).toEqual({ kind: 'home', place });
  });

  test('a Home window target keeps the agent session it should open', () => {
    const target = {
      kind: 'home',
      place: WORKSPACE,
      destination: { kind: 'agent-session', agentSession: 'chat-1' },
    };
    expect(WindowTargetSchema.parse(target)).toEqual(target);
  });

  test.each([
    ['that names no place', { kind: 'home' }],
    [
      'of a workspace without the account it belongs to',
      { kind: 'home', place: { host: 'cloud', workspaceId: 'wsp_1' } },
    ],
  ])('refuses a Home %s', (_case, target) => {
    expect(WindowTargetSchema.safeParse(target).success).toBe(false);
  });
});

describe('what a page asks of main about where things land', () => {
  test.each([
    { kind: 'take-target' },
    { kind: 'open-window', brain: CLOUD_BRAIN },
    { kind: 'open-window', brain: LOCAL_BRAIN, destination: { kind: 'doc', path: 'notes.md' } },
    { kind: 'brain-deleted', brain: LOCAL_BRAIN },
  ])('admits $kind', (request) => {
    expect(LandingRequestSchema.safeParse(request).success).toBe(true);
  });

  test.each([
    ['a new window for a brain named by its folder', { kind: 'open-window', folder: '/Users/x' }],
    ['a target the page tries to hand itself', { kind: 'take-target', target: { kind: 'brain' } }],
  ])('refuses %s', (_case, request) => {
    expect(LandingRequestSchema.safeParse(request).success).toBe(false);
  });
});
