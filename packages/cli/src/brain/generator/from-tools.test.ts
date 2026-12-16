import { expect, test, vi } from 'vitest';
import { createBrainCommand } from './index.ts';

function readOnlyOf(argv: readonly string[]) {
  const dispatch = vi.fn(async () => ({ content: [], structuredContent: {} }));
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    local: async () => undefined,
    io: { out: () => {}, err: () => {} },
  });
  return cli.run([...argv]).then(() => dispatch.mock.calls.map(([call]) => call.readOnly));
}

test.each([
  { argv: ['brains'], readOnly: true },
  { argv: ['brains', 'list'], readOnly: true },
  { argv: ['workspaces', 'list'], readOnly: true },
  { argv: ['brains', 'update', '--brain', 'acme/docs', '--op.name', 'Docs'], readOnly: false },
  { argv: ['members', 'list', '--brain', 'acme/docs'], readOnly: true },
  {
    argv: [
      'members',
      'remove',
      '--brain',
      'acme/docs',
      '--op.userId',
      'u_2',
      '--op.ifMatch',
      '"current-role"',
    ],
    readOnly: false,
  },
  { argv: ['invitations', 'list', '--op.workspaceId', 'acme'], readOnly: true },
  {
    argv: ['invitations', 'delete', '--op.workspaceId', 'acme', '--op.invitationId', 'inv_1'],
    readOnly: false,
  },
])('$argv sends readOnly $readOnly, from the operation it selects', async ({ argv, readOnly }) => {
  expect(await readOnlyOf(argv)).toEqual([readOnly]);
});

test.each([
  { env: { CLAUDECODE: '1' }, client: 'claude-code' },
  { env: { CODEX_THREAD_ID: 't1' }, client: 'codex' },
  { env: { OK_AGENT_NAME: 'my-agent' }, client: 'my-agent' },
  { env: {}, client: undefined },
])(
  'a tool call names the agent running the CLI ($client) as its client, and a person typing it names none',
  async ({ env, client }) => {
    const dispatch = vi.fn(async () => ({ content: [], structuredContent: {} }));
    const cli = createBrainCommand({
      name: 'test-ok',
      version: '1.2.3',
      cwd: '/invoked',
      env,
      dispatch,
      local: async () => undefined,
      io: { out: () => {}, err: () => {} },
    });
    await cli.run(['exec', '--brain', 'acme/docs', 'ls']);
    expect(dispatch.mock.calls.map(([call]) => call.client)).toEqual([
      client === undefined ? { version: '1.2.3' } : { name: client, version: '1.2.3' },
    ]);
  },
);

const CONSENT_REFUSAL = {
  content: [],
  isError: true,
  structuredContent: {
    error: {
      code: 'upload-consent-required',
      message: 'Ask the user first.',
      retryable: false,
      data: {
        folder: '/notes',
        files: 4,
        bytes: 12,
        uploadTo:
          'a new Cloud brain in the workspace Acme, which everyone in that workspace can open',
      },
    },
  },
};

const PARTIAL_COUNT_REFUSAL = {
  content: [],
  isError: true,
  structuredContent: {
    error: {
      code: 'upload-consent-required',
      message: 'Ask the user first.',
      retryable: false,
      data: { folder: '/notes', files: 4, bytes: 12, countComplete: false },
    },
  },
};

function consentCli(
  confirm?: (question: string) => Promise<boolean>,
  refusal: typeof CONSENT_REFUSAL | typeof PARTIAL_COUNT_REFUSAL = CONSENT_REFUSAL,
) {
  const dispatch = vi.fn(async (call: { arguments: Record<string, unknown> }) =>
    (call.arguments.op as { uploadConsent?: boolean }).uploadConsent === true
      ? { content: [], structuredContent: { result: 'synced', folder: '/notes' } }
      : refusal,
  );
  let exit = 0;
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    local: async () => undefined,
    io: { out: () => {}, err: () => {} },
    ...(confirm === undefined ? {} : { confirm }),
  });
  return {
    run: async (argv: readonly string[]) => {
      await cli.run([...argv]).catch((error: { exitCode?: number }) => {
        exit = error.exitCode ?? 1;
      });
      return exit;
    },
    sent: () =>
      dispatch.mock.calls.map(
        ([call]) => (call.arguments.op as { uploadConsent?: boolean }).uploadConsent,
      ),
  };
}

test('in a terminal, a folder upload refused for consent asks the person and resends with their yes', async () => {
  const asked: string[] = [];
  const cli = consentCli(async (question) => {
    asked.push(question);
    return true;
  });
  await cli.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(asked).toEqual([
    'Upload 4 files from /notes to a new Cloud brain in the workspace Acme, which everyone in that workspace can open? [y/N] ',
  ]);
  expect(cli.sent()).toEqual([undefined, true]);
});

test('a count the folder walk could not finish is asked about as a lower bound', async () => {
  const asked: string[] = [];
  const cli = consentCli(async (question) => {
    asked.push(question);
    return false;
  }, PARTIAL_COUNT_REFUSAL);
  await cli.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(asked).toEqual(['Upload at least 4 files from /notes to OpenKnowledge Cloud? [y/N] ']);
});

test('control characters in the folder or the destination never reach the terminal question', async () => {
  const asked: string[] = [];
  const cli = consentCli(
    async (question) => {
      asked.push(question);
      return false;
    },
    {
      ...CONSENT_REFUSAL,
      structuredContent: {
        error: {
          ...CONSENT_REFUSAL.structuredContent.error,
          data: {
            folder: '/no\r\ntes\u0007',
            files: 4,
            bytes: 12,
            uploadTo:
              'a new Cloud brain in the workspace \u001b[2JAc\u009b\u007fme\u001b]0;x\u0007',
          },
        },
      },
    },
  );
  await cli.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(asked).toEqual([
    'Upload 4 files from /notes to a new Cloud brain in the workspace [2JAcme]0;x? [y/N] ',
  ]);
});

test('a no in the terminal sends nothing more', async () => {
  const cli = consentCli(async () => false);
  await cli.run(['brains', 'bind_folder', '--brain', 'acme/notes', '--op.folder', '/notes']);
  expect(cli.sent()).toEqual([undefined]);
});

test('without a terminal, or with consent explicitly withheld, nobody is asked', async () => {
  const quiet = consentCli();
  await quiet.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(quiet.sent()).toEqual([undefined]);
  const asked: string[] = [];
  const withheld = consentCli(async (question) => {
    asked.push(question);
    return true;
  });
  await withheld.run([
    'brains',
    'create_from_folder',
    '--op.folder',
    '/notes',
    '--no-op.uploadConsent',
  ]);
  expect(asked).toEqual([]);
  expect(withheld.sent()).toEqual([false]);
});
