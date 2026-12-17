import {
  FOLDER_SYNC_BLOCKED_CODES,
  FOLDER_SYNC_REFUSAL_CODES,
} from '@inkeep/openknowledge-core/background-host/control/folder-sync';
import { currentErrorCode } from '@inkeep/openknowledge-server/brain-forwarding';
import { EXEC_REFUSAL_CODES } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { expect, test } from 'vitest';
import { refusalOf } from '../../../server/src/bash/refusals.ts';
import { commitFailure } from '../../../server/src/mcp/brain/shared/commit-failure.ts';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import type { OutputFormat } from '../output-format.ts';
import exitCodes from './exit-codes.json' with { type: 'json' };
import { printBrainResult } from './output.ts';

function result(tool: string, body: Record<string, unknown>, format: OutputFormat = 'text') {
  const out: string[] = [];
  const err: string[] = [];
  const code = printBrainResult(tool, { content: [], structuredContent: body }, format, {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  });
  return { code, out: out.join(''), err: err.join('') };
}

test.each([
  ['cloud-token-no-app', true, 69],
  ['cloud-token-signed-out', false, 69],
  ['cloud-unavailable', true, 69],
  ['cloud-offline', true, 69],
  ['cloud-request-interrupted', false, 69],
  ['local-host-unavailable', true, 69],
  ['local-request-interrupted', false, 69],
  ['local-connection-blocked', false, 69],
  ['host-mismatch', false, 69],
  ['brain-unavailable', true, 75],
  ['brain-unavailable', false, 69],
  ['brain-busy', false, 75],
  ['read-failed', true, 75],
  ['reserved-path', false, 65],
  ['invalid-name', false, 65],
  ['symlink-unsupported', false, 65],
  ['name-collision', false, 65],
  ['same-file', false, 65],
  ['asset-rename-too-many-references', false, 65],
  ['document-in-conflict', false, 65],
  ['asset-uploading', true, 75],
  ['case-clash', false, 65],
  ['page-extension', false, 65],
  ['brain-changed', true, 75],
  ['overwrite-unread', false, 65],
  ['storage-full', false, 65],
  ['brain-error', false, 1],
  ['exec-failed', false, 1],
])('ordered exec error %s maps to %i', (code, retryable, expected) => {
  expect(
    result('exec', { stdout: '', exitCode: 0, error: { code, retryable, message: 'reason' } }).code,
  ).toBe(expected);
});

test.each([
  [true, 75],
  [false, 69],
])(
  'an overloaded Cloud answer with retryable %s exits %i, so a read is retried after its wait and a change is checked first',
  (retryable, expected) => {
    expect(
      result('projects', { error: { code: 'api-overloaded', message: 'reason', retryable } }).code,
    ).toBe(expected);
  },
);

test.each(['links', 'comments', 'versions', 'properties', 'upload', 'read_asset'])(
  '%s exits 65 for a brain that did not finish opening, and 75 while it is still opening',
  (tool) => {
    expect(
      result(tool, {
        error: {
          code: 'brain-open-failed',
          message: 'The brain did not finish opening. Tell the user rather than retrying.',
          retryable: false,
          data: {
            reason: 'unavailable',
            type: 'urn:openknowledge:error:brain-open-failed',
            committed: false,
          },
        },
      }).code,
    ).toBe(65);
    expect(
      result(tool, {
        error: {
          code: 'api-unavailable',
          message: 'The brain is still opening. Wait 2 seconds, then try again.',
          retryable: true,
          data: { type: 'urn:openknowledge:error:brain-busy' },
        },
      }).code,
    ).toBe(75);
  },
);

test.each([
  ['answered over HTTP', { status: 400 }],
  ['answered without a status', {}],
])('a comment over the length limit exits 65 when %s', (_how, answered) => {
  expect(
    result('comments', {
      error: {
        code: 'payload-too-large',
        message: 'Comment text is longer than a comment accepts',
        retryable: false,
        ...answered,
        data: { reason: 'too_large', type: 'urn:openknowledge:error:payload-too-large' },
      },
    }).code,
  ).toBe(65);
});

test('the exec summary counts each kind of change the command made', () => {
  expect(
    result('exec', {
      wrote: [
        { path: 'a.md', op: 'create' },
        { path: 'b.md', op: 'update' },
        { path: 'c.md', op: 'delete' },
        { path: 'd.md', op: 'delete' },
        { path: 'e.md', op: 'rename', from: 'old.md' },
        { path: 'f', op: 'mkdir' },
      ],
    }).err,
  ).toBe(
    'Wrote 2 paths, deleted 2 paths, moved 1 path, created 1 folder: a.md, b.md, c.md, d.md, e.md, ….\n',
  );
  expect(result('exec', { wrote: [{ path: 'c.md', op: 'delete' }] }).err).toBe(
    'Deleted 1 path: c.md.\n',
  );
});

test('exec text mode says when a read has advisories, counting findings and not clean files', () => {
  expect(
    result('exec', {
      stdout: 'page\n',
      wrote: [],
      advisories: [
        {
          path: 'a.md',
          warnings: [{ code: 'MD041' }, { code: 'MD012' }],
          brokenLinks: [{ target: 'x' }],
        },
        { path: 'b.md', brokenLinks: [] },
      ],
    }),
  ).toEqual({ code: 0, out: 'page\n', err: '3 advisories; rerun with --json\n' });
  expect(
    result('exec', {
      stdout: '',
      wrote: [],
      advisories: [{ path: 'b.md', brokenLinks: [] }],
    }).err,
  ).toBe('');
});

test('exec text mode never tells a command that wrote to run itself again', () => {
  const { err } = result('exec', {
    wrote: [{ path: 'a.md', op: 'update' }],
    advisories: [{ path: 'a.md', warnings: [{ code: 'MD041' }], brokenLinks: [] }],
  });
  expect(err).toBe(
    'Wrote 1 path: a.md.\n1 advisory; read the changed files with --advise --json\n',
  );
});

test('exec text mode prints a merge notice itself, since a later read cannot show it', () => {
  const { err } = result('exec', {
    wrote: [{ path: 'a.md', op: 'update' }],
    advisories: [
      {
        path: 'a.md',
        warnings: [
          { code: 'content_divergence', detail: 'The saved page differs from what you sent.' },
          { code: 'mermaid_parse_error', detail: 'Diagram 1 does not parse.' },
        ],
        brokenLinks: [],
      },
      {
        path: 'b.md',
        warnings: [{ code: 'disk_edit_reconciled', detail: 'A disk edit was merged.' }],
        brokenLinks: [],
      },
    ],
  });
  expect(err).toBe(
    'Wrote 1 path: a.md.\na.md: content_divergence; read it again before editing.\nb.md: disk_edit_reconciled; read it again before editing.\n1 advisory; read the changed files with --advise --json\n',
  );
});

test('exec text mode does not count notices or tell a deduplicated write to rerun', () => {
  const duplicate = result('exec', {
    duplicateOf: { committedAt: 't', files: 1 },
    wrote: [],
    advisories: [],
  });
  expect(duplicate.err).toContain('Already applied at t');
  expect(duplicate.err).not.toContain('advisor');
  expect(duplicate.err).not.toContain('rerun with --json');
});

test('exec text mode reports unchanged writes and each warning with its code, which json mode leaves to the result', () => {
  const body = {
    stdout: '',
    wrote: [],
    unchanged: [
      { path: 'a.md', op: 'update' },
      { path: 'b.md', op: 'chmod' },
    ],
    advisories: [],
    warnings: [
      { code: 'move_links_skipped', detail: 'first warning' },
      { code: 'file_not_delivered', detail: 'second warning' },
    ],
  };
  const text = result('exec', body).err.split('\n').filter(Boolean);
  expect(text).toHaveLength(3);
  expect(text[0]).toContain('a.md (update)');
  expect(text[0]).toContain('b.md (chmod)');
  expect(text[1]).toContain('move_links_skipped');
  expect(text[1]).toContain('first warning');
  expect(text[2]).toContain('file_not_delivered');
  expect(text[2]).toContain('second warning');
  expect(result('exec', body, 'json').err).toBe('');
});

test('json mode prints no advisory line', () => {
  expect(
    result(
      'exec',
      { wrote: [], advisories: [{ path: 'a.md', warnings: [{ code: 'x' }], brokenLinks: [] }] },
      'json',
    ).err,
  ).toBe('');
});

test('other tool errors exit 1 and raw stdout has no extra newline', () => {
  expect(result('search', { error: { code: 'unknown', message: 'reason' } }).code).toBe(1);
  expect(
    result('exec', {
      stdout: 'exact\n\n',
      stderr: 'shell',
      exitCode: 7,
      wrote: [{ path: 'a.md', op: 'create' }],
    }),
  ).toEqual({ code: 7, out: 'exact\n\n', err: 'shell\nWrote 1 path: a.md.\n' });
});

test('a brain tool prints its result as text by default, field names kept, and as JSON when asked', () => {
  const body = {
    result: 'syncing',
    created: true,
    brain: { id: 'b3', qualifiedName: 'acme/research', url: 'https://cloud.example/acme/research' },
    folder: '/Users/me/research',
    pending: 12,
    notices: ['Sync keeps running while the app is open.'],
  };
  expect(result('brains', body)).toEqual({
    code: 75,
    out: [
      'result: syncing',
      'created: true',
      'brain:',
      '  id: b3',
      '  qualifiedName: acme/research',
      '  url: https://cloud.example/acme/research',
      'folder: /Users/me/research',
      'pending: 12',
      'notices:',
      '  - Sync keeps running while the app is open.',
      '',
    ].join('\n'),
    err: '',
  });
  expect(result('brains', body, 'json')).toEqual({
    code: 75,
    out: `${JSON.stringify(body, null, 2)}\n`,
    err: '',
  });
});

test('a brain tool error prints its other fields on stderr after the code as text, and the error object as JSON', () => {
  const message =
    'More than one workspace can hold the brain. Ask the user which, then pass its ID as workspaceId.';
  const body = {
    error: {
      code: 'workspace-required',
      message,
      retryable: false,
      data: {
        workspaces: [
          { id: 'w1', name: 'Research' },
          { id: 'w2', name: 'Design' },
        ],
      },
    },
  };
  expect(result('brains', body)).toEqual({
    code: 64,
    out: '',
    err: [
      `workspace-required: ${message}`,
      'retryable: false',
      'data:',
      '  workspaces:',
      '    - id: w1',
      '      name: Research',
      '    - id: w2',
      '      name: Design',
      '',
    ].join('\n'),
  });
  expect(result('brains', body, 'json')).toEqual({
    code: 64,
    out: `${JSON.stringify(body, null, 2)}\n`,
    err: `workspace-required: ${message}\n`,
  });
});

test('a skills import refused as url_not_allowed names the global import', () => {
  const refusal = {
    error: {
      code: 'invalid-request',
      status: 400,
      message:
        'Only skills.sh sources and owner/repo shorthands can be imported in this workspace.',
      data: { reason: 'url_not_allowed' },
    },
  };
  expect(result('skills', refusal)).toEqual({
    code: 64,
    out: '',
    err: `invalid-request: ${refusal.error.message}\nstatus: 400\ndata:\n  reason: url_not_allowed\nTo import a local directory or Git repository into your skills on this computer, add --scope global.\n`,
  });
  expect(result('skills', refusal, 'json').out).toBe(`${JSON.stringify(refusal, null, 2)}\n`);
  expect(result('skill_registry', refusal).err).not.toContain('--scope global');
});

test('a skills import refused with the url-not-allowed code names the global import', () => {
  const refusal = {
    error: {
      code: 'url-not-allowed',
      status: 400,
      retryable: false,
      message:
        'Only skills.sh sources and owner/repo shorthands can be imported in this workspace.',
    },
  };
  expect(result('skills', refusal)).toEqual({
    code: 64,
    out: '',
    err: `url-not-allowed: ${refusal.error.message}\nstatus: 400\nretryable: false\nTo import a local directory or Git repository into your skills on this computer, add --scope global.\n`,
  });
  expect(result('skill_registry', refusal).err).not.toContain('--scope global');
});

test.each(['unsupported-project-filesystem', 'unsupported-brain-filesystem'])(
  'a folder on a drive folder sync cannot use exits 65 under either spelling, %s',
  (code) => {
    expect(
      result('brains', { error: { code, message: 'The folder is on a drive it cannot use.' } })
        .code,
    ).toBe(65);
  },
);

test.each(['binary-unsupported', 'invalid-markdown-content'])(
  'skill-import data refusal %s exits 65',
  (code) => {
    expect(result('skills', { error: { code, message: 'Nothing was applied.' } }).code).toBe(65);
  },
);

test.each([undefined, 0, 2])(
  'duplicate changedSince=%s never reruns and identifies earlier run',
  (changedSince) => {
    const r = result('exec', {
      stdout: '',
      exitCode: 0,
      duplicateOf: { committedAt: '2026-09-28T00:00:00Z', files: 2, changedSince },
    });
    expect(r.code).toBe(changedSince ? 65 : 0);
    expect(r.err).toContain('2026-09-28T00:00:00Z');
    expect(r.err).toContain('--rerun');
  },
);

const SAVED = '/tmp/open-knowledge-cloud-x';

test('plain exec prints each downloaded file after the shell output and keeps the shell exit code', () => {
  expect(
    result('exec', {
      stdout: 'note text',
      stderr: 'cat: /brain/img/logo.png: No such file or directory\n',
      exitCode: 1,
      wrote: [],
      filesRead: [
        {
          path: '/brain/img/logo.png',
          type: 'image/png',
          size: 48,
          localPath: `${SAVED}/img/logo.png`,
        },
        {
          path: '/brain/brief.pdf',
          type: 'application/pdf',
          size: 9,
          localPath: `${SAVED}/brief.pdf`,
        },
      ],
    }),
  ).toEqual({
    code: 1,
    out: `note text\nSaved /brain/img/logo.png to ${SAVED}/img/logo.png\nSaved /brain/brief.pdf to ${SAVED}/brief.pdf\n`,
    err: 'cat: /brain/img/logo.png: No such file or directory\n',
  });
});

test('a file that could not be downloaded is named on stderr and exits 69 with the shell output kept', () => {
  const body = {
    stdout: 'kept\n',
    stderr: 'shell',
    exitCode: 0,
    wrote: [{ path: 'a.md', op: 'create' }],
    filesRead: [
      { path: '/brain/a.png', type: 'image/png', size: 4, localPath: `${SAVED}/a.png` },
      {
        path: '/brain/b.png',
        type: 'image/png',
        size: 4,
        downloadError: 'Cloud answered HTTP 404.',
      },
    ],
  };
  expect(result('exec', body)).toEqual({
    code: 69,
    out: `kept\nSaved /brain/a.png to ${SAVED}/a.png\n`,
    err: 'shell\nWrote 1 path: a.md.\nCould not download /brain/b.png: Cloud answered HTTP 404.\n',
  });
  const json = result('exec', body, 'json');
  expect(json.code).toBe(69);
  expect(JSON.parse(json.out)).toEqual(body);
  expect(json.err).toBe(
    'Wrote 1 path: a.md.\nCould not download /brain/b.png: Cloud answered HTTP 404.\n',
  );
});

test('json emits the complete structured result and refusal says nothing was applied', () => {
  const body = {
    stdout: '',
    exitCode: 1,
    wrote: [],
    error: {
      code: 'reserved-path',
      message: 'Refused: .openknowledge/data. Nothing was applied.',
    },
  };
  expect(JSON.parse(result('exec', body, 'json').out)).toEqual(body);
  expect(result('exec', body).err).toContain('Refused: .openknowledge/data. Nothing was applied.');
});

const frozenExitCodes = exitCodes as Record<string, Record<string, number>>;
const retryableExecCodes = new Set(
  EXEC_REFUSAL_CODES.filter((refusal) => refusal.retryable).map((refusal) => refusal.code),
);
const retryableCodes: Record<string, ReadonlySet<string>> = {
  brains: new Set(['concurrent-operation']),
  exec: retryableExecCodes,
  skills: retryableExecCodes,
  versions: new Set([
    ...retryableExecCodes,
    'history-unavailable',
    'asset-link-unavailable',
    'asset-not-ready',
  ]),
  read_asset: new Set(['asset-not-ready', 'asset-link-unavailable', 'read-failed']),
};

test.each([
  ['unknown-project', 'unknown-brain'],
  ['project-required', 'brain-required'],
  ['project-busy', 'brain-busy'],
])('an older server answering the earlier code %s no longer exits as %s', (earlier, current) => {
  const answered = (code: string) =>
    result('exec', { stdout: '', exitCode: 0, error: { code, retryable: false, message: 'x' } })
      .code;
  expect(answered(earlier)).not.toBe(answered(current));
});

test('read_asset exits 1 for an upload that stopped, which reading again cannot fix', () => {
  expect(
    result('read_asset', {
      error: { code: 'asset-not-ready', message: 'Upload it again.', retryable: false },
    }).code,
  ).toBe(1);
});

test('exit codes keep their meaning across releases', () => {
  for (const [tool, codes] of Object.entries(frozenExitCodes))
    for (const [code, exit] of Object.entries(codes)) {
      const retryable = retryableCodes[tool]?.has(currentErrorCode(code)) ?? false;
      expect(
        result(tool, { error: { code, message: 'reason', retryable } }).code,
        `${tool} ${code}`,
      ).toBe(exit);
    }
});

test('every folder sync refusal is frozen in the brains exit table and exits as registered', () => {
  for (const code of FOLDER_SYNC_REFUSAL_CODES) {
    const frozen = frozenExitCodes.brains?.[code];
    expect(frozen, `register ${code} under brains in exit-codes.json`).toBeDefined();
    expect(frozen, code).not.toBe(1);
    expect(
      result('brains', { error: { code, message: 'reason', retryable: false } }).code,
      code,
    ).toBe(frozen);
  }
});

const DOCUMENTED_BLOCKED_EXITS: Readonly<Record<string, number>> = {
  'review-pending': 65,
  conflict: 65,
  'needs-attention': 65,
  'git-branches-required': 65,
  'folder-missing': 65,
  'auth-expired': 69,
  locked: 69,
  'disk-full': 69,
  offline: 69,
  error: 69,
};

test('every folder sync block exits as the exit table documents it', () => {
  for (const code of FOLDER_SYNC_BLOCKED_CODES)
    expect(
      result('brains', { result: 'blocked', blocked: { code, message: 'reason' } }).code,
      code,
    ).toBe(DOCUMENTED_BLOCKED_EXITS[code]);
});

test.each([
  ['synced', 0],
  ['syncing', 75],
  ['created-not-synced', 69],
] as const)('a folder sync that answers %s exits %i', (state, exit) => {
  expect(result('brains', { result: state }).code).toBe(exit);
});

test.each(['exec', 'skills', 'versions'])(
  'every shell refusal %s can answer is frozen at 65 or retryable 75',
  (tool) => {
    expect(EXEC_REFUSAL_CODES.map((refusal) => refusal.code)).toContain('asset-uploading');
    for (const { code, retryable } of EXEC_REFUSAL_CODES) {
      const expected = retryable ? 75 : 65;
      expect(frozenExitCodes[tool]?.[code], `register ${code} in exit-codes.json`).toBe(expected);
      expect(
        result(tool, { error: { code, message: 'reason', retryable } }).code,
        `${code} exits ${expected}`,
      ).toBe(expected);
    }
  },
);

test.each(['skills', 'versions'])(
  '%s preserves shell refusal classification through the shared commit adapter',
  (tool) => {
    for (const { code, retryable } of EXEC_REFUSAL_CODES) {
      const error = commitFailure(
        {
          kind: 'refused',
          run: {
            cwd: '/project',
            stdout: '',
            stderr: '',
            exitCode: 1,
            refusal: refusalOf(code, 'write', 'note.md'),
            reads: [],
            assetReads: [],
            filesRead: [],
            changes: undefined,
          },
        },
        'Writing note.md',
        'write-failed',
      );
      expect(error?.retryable, `${tool} ${code}`).toBe(retryable);
      expect(result(tool, { error }).code, `${tool} ${code}`).toBe(retryable ? 75 : 65);
    }
  },
);

test.each([
  ['a restore whose ifMatch is stale', 'precondition-failed', 412, false, 65],
  ['a version the file or document does not have', 'not-found', 404, false, 64],
  ['a document op on a stored file', 'conflict', 409, false, 65],
  ['a version whose stored history is damaged', 'gone', 410, false, 1],
  ['a history unreachable right now', 'api-unavailable', undefined, true, 75],
  ['a cursor issued for another file', 'invalid-request', 400, false, 64],
  ['a restore by a member who can only view', 'forbidden', 403, false, 65],
])('versions exits for %s as the route answers it', (_case, code, status, retryable, exit) => {
  expect(result('versions', { error: { code, status, message: 'reason', retryable } }).code).toBe(
    exit,
  );
});

test.each([
  ['an unreadable stored comment', 'storage-error', 503, false, 1],
  ['a comment store that asks for a wait', 'storage-error', 503, true, 75],
])(
  'comments exits for %s as its error says, not as its status alone would',
  (_case, code, status, retryable, exit) => {
    const error = { code, status, message: 'reason', retryable };
    expect(result('comments', { error }).code).toBe(exit);
  },
);

test.each([
  ['a share change whose outcome is unknown', 'write-outcome-unknown', 504, false, 69],
  ['a share read the API could not answer', 'api-unavailable', undefined, true, 75],
])('%s exits %i', (_case, code, status, retryable, exit) => {
  const error = { code, status, message: 'reason', retryable };
  expect(result('share', { error }).code).toBe(exit);
});

test.each([
  ['asks for a wait', 75, true],
  ['names no wait', 65, false],
])('a conflict with another operation that %s exits %i', (_case, exit, retryable) => {
  const error = { code: 'concurrent-operation', status: 409, message: 'reason', retryable };
  expect(result('skills', { error }).code).toBe(exit);
});

test('a links refusal exits 75 while the link index is building and 1 when retrying cannot help', () => {
  const building = {
    code: 'api-unavailable',
    message:
      'Links were not read: the link index is catching up with recent changes, and an answer now could miss some links. Try again in 2 seconds, or use `exec` with `grep -rl` on the page name instead.',
    retryable: true,
    data: { reason: 'index_building', retryAfterSeconds: 2 },
  };
  const noIndex = {
    code: 'api-unavailable',
    message:
      'This brain has no link index (no source). Retrying will not help: use `exec` with `grep -rl` on the page name instead.',
    retryable: false,
  };
  expect(result('links', { error: building }).code).toBe(75);
  expect(result('links', { error: noIndex }).code).toBe(1);
});

test('an app below the Cloud floor shows the Cloud advice once and exits 78', () => {
  const advice =
    'This OpenKnowledge app (0.85.1) is older than this Cloud brain supports (0.86.0 or newer), so nothing ran. Update the app (run `openknowledge update`, or download it from https://openknowledge.ai/download), or connect your agent to the OpenKnowledge Cloud MCP at https://app.openknowledge.com/mcp.';
  const r = result('exec', { error: { code: 'client-outdated', message: advice } });
  expect(r.code).toBe(78);
  expect(r.err).toBe(`client-outdated: ${advice}\n`);
});

test.each([
  undefined,
  { reason: 'client-outdated' },
  { reason: 'client-outdated', minAppVersion: 88, appVersion: '0.87.0' },
  { reason: 'another-conflict', minAppVersion: '0.88.0', appVersion: '0.87.0' },
])('does not reinterpret an ordinary API conflict as a client version refusal: %j', (data) => {
  const r = result(
    'projects',
    {
      error: {
        code: 'conflict',
        status: 409,
        message: 'The resource changed.',
        retryable: false,
        data,
      },
    },
    'json',
  );
  expect(r.code).toBe(65);
  expect(r.err).toBe('conflict: The resource changed.\n');
  expect(JSON.parse(r.out).error.message).toBe('The resource changed.');
});

test.each([
  ['invalid-request', 400, 64],
  ['forbidden', 403, 65],
  ['internal', 500, 1],
])(
  'does not reinterpret %s as a client version refusal from data alone',
  (code, status, expected) => {
    const r = result('projects', {
      error: {
        code,
        status,
        message: 'Another failure.',
        retryable: false,
        data: { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' },
      },
    });
    expect(r.code).toBe(expected);
    expect(r.err).toBe(
      `${code}: Another failure.\nstatus: ${status}\nretryable: false\ndata:\n  reason: client-outdated\n  minAppVersion: 0.88.0\n  appVersion: 0.87.0\n`,
    );
  },
);

test.each(['unknown-tool', 'legacy-arguments'])(
  'a Cloud refusal with %s points at a CLI older than Cloud and exits 64',
  (code) => {
    const r = result('exec', { error: { code, message: 'Tool write not found' } });
    expect(r.code).toBe(64);
    expect(r.err).toBe(
      `${code}: Tool write not found\nThis CLI may be older than OpenKnowledge Cloud. Run \`openknowledge status\` to check.\n`,
    );
  },
);

function textOnly(text: string) {
  const err: string[] = [];
  const code = printBrainResult(
    'exec',
    { content: [{ type: 'text', text }], isError: true },
    'text',
    { out: () => {}, err: (line) => err.push(line) },
  );
  return { code, err: err.join('') };
}

test.each([
  [
    'Input validation error: Invalid arguments for tool exec: Too big: expected string to have <=100 characters',
    'invalid-arguments',
  ],
  [
    'Input validation error: Invalid arguments for tool skills: legacy-arguments: `skills` does not take `name` anymore. Nothing ran.',
    'legacy-arguments',
  ],
])('a Cloud input refusal answered as text is a usage error, not a retry: %s', (text, code) => {
  const r = textOnly(text);
  expect(r.code).toBe(64);
  expect(r.err).toBe(
    `${code}: ${text}\nThis CLI may be older than OpenKnowledge Cloud. Run \`openknowledge status\` to check.\n`,
  );
});

test('a genuinely malformed answer still asks to check the host', () => {
  const r = textOnly('something went wrong');
  expect(r.code).toBe(69);
  expect(r.err).toContain('The brain returned no structured result.');
});

test('a local invalid-arguments refusal does not blame the CLI version', () => {
  const r = result('exec', { error: { code: 'invalid-arguments', message: 'Bad flag.' } });
  expect(r.code).toBe(64);
  expect(r.err).not.toContain('openknowledge status');
});

test.each([409, undefined])(
  'a self-managed CLI explains the rebuild for outdated replies with status %s',
  (status) => {
    ossInstall('https://s.example');
    const error = {
      code: 'client-outdated',
      message: 'Download the app',
      ...(status === undefined ? {} : { status }),
    };
    const printed = result('exec', { error }, 'json');
    expect(printed.code).toBe(78);
    expect(JSON.parse(printed.out).error.message).toMatch(/Rebuild from newer source/);
    expect(printed.out).not.toMatch(/download|openknowledge-oss update/i);
    expect(
      result('exec', { error: { code: 'conflict', status: 409, message: 'conflict' } }).code,
    ).toBe(65);
  },
);
