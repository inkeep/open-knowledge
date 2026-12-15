import { describe, expect, test } from 'vitest';
import { brainCapabilities } from '../../public-api/capabilities.ts';
import {
  ALL_FILE_OPS_CAPABILITIES,
  FILE_OP_CAPABILITY_KEYS,
  FileOpsCapabilitiesSchema,
  PrincipalSuccessSchema,
  ProblemDetailsSchema,
  ProblemTypeSchema,
  ServerInfoSuccessSchema,
  StoredPrincipalIdentitySchema,
  UploadAssetSuccessSchema,
} from './index.ts';

const validPrincipal = {
  ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
  id: 'principal-abc123',
  displayName: 'Ada Lovelace-King',
  displayEmail: 'miles@example.com',
  display_name: 'Ada Lovelace-King',
  display_email: 'miles@example.com',
  source: 'git_config' as const,
  createdAt: '2026-04-27T00:00:00.000Z',
};

describe('PrincipalSuccessSchema', () => {
  test('parses a valid git-config principal', () => {
    const result = PrincipalSuccessSchema.safeParse(validPrincipal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.id).toBe('principal-abc123');
      expect(result.data.display_name).toBe('Ada Lovelace-King');
      expect(result.data.source).toBe('git_config');
    }
  });

  test('reads a local identity file written with the source git-config as git_config', () => {
    const { capabilities: _capabilities, createdAt: _at, ...identity } = validPrincipal;
    const written = { ...identity, source: 'git-config', created_at: '2026-04-27T00:00:00Z' };
    expect(StoredPrincipalIdentitySchema.parse(written).source).toBe('git_config');
    expect(StoredPrincipalIdentitySchema.safeParse({ ...written, source: 'git' }).success).toBe(
      false,
    );
  });

  test('parses a valid synthesized principal', () => {
    const result = PrincipalSuccessSchema.safeParse({
      ...validPrincipal,
      source: 'synthesized',
      display_name: 'Local User',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.source).toBe('synthesized');
    }
  });

  test('parses a valid authenticated principal', () => {
    const result = PrincipalSuccessSchema.safeParse({
      ...validPrincipal,
      source: 'authenticated',
      display_name: 'Ada Lovelace',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.source).toBe('authenticated');
    }
  });

  test('preserves unknown fields for forward-compat (loose schema)', () => {
    const result = PrincipalSuccessSchema.safeParse({
      ...validPrincipal,
      future_field: 'new-server-value',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).future_field).toBe('new-server-value');
    }
  });

  test('fails when id is missing', () => {
    const { id: _id, ...withoutId } = validPrincipal;
    const result = PrincipalSuccessSchema.safeParse(withoutId);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
  });

  test('fails when id is an empty string', () => {
    const result = PrincipalSuccessSchema.safeParse({ ...validPrincipal, id: '' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
  });

  test('fails when display_name is an empty string', () => {
    const result = PrincipalSuccessSchema.safeParse({ ...validPrincipal, display_name: '' });
    expect(result.success).toBe(false);
  });

  test('accepts empty display_email (field is server-only; absence should not discard usable name+id)', () => {
    const result = PrincipalSuccessSchema.safeParse({ ...validPrincipal, display_email: '' });
    expect(result.success).toBe(true);
  });

  test('keeps a source this version does not know', () => {
    const result = PrincipalSuccessSchema.safeParse({ ...validPrincipal, source: 'ldap' });
    expect(result.success && result.data.source).toBe('ldap');
  });

  test('fails when source is not a string', () => {
    const result = PrincipalSuccessSchema.safeParse({ ...validPrincipal, source: 42 });
    expect(result.success).toBe(false);
  });

  test('fails when display_name is not a string', () => {
    const result = PrincipalSuccessSchema.safeParse({
      ...validPrincipal,
      display_name: 42,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
  });

  test('fails when the entire object is null', () => {
    const result = PrincipalSuccessSchema.safeParse(null);
    expect(result.success).toBe(false);
  });
});

describe('ProblemTypeSchema', () => {
  test('accepts the seeded upload-side URN tokens', () => {
    const tokens = [
      'urn:openknowledge:error:malformed-upload',
      'urn:openknowledge:error:collision-exhaustion',
      'urn:openknowledge:error:storage-full',
      'urn:openknowledge:error:storage-readonly',
      'urn:openknowledge:error:storage-error',
      'urn:openknowledge:error:no-file-received',
      'urn:openknowledge:error:path-escape',
    ];
    for (const t of tokens) {
      const result = ProblemTypeSchema.safeParse(t);
      expect(result.success).toBe(true);
    }
  });

  test('accepts the cross-handler shared URN tokens', () => {
    const tokens = [
      'urn:openknowledge:error:method-not-allowed',
      'urn:openknowledge:error:invalid-request',
      'urn:openknowledge:error:internal',
      'urn:openknowledge:error:derived-index-unavailable',
    ];
    for (const t of tokens) {
      const result = ProblemTypeSchema.safeParse(t);
      expect(result.success).toBe(true);
    }
  });

  test('accepts the local-op security gate URN tokens', () => {
    const tokens = [
      'urn:openknowledge:error:loopback-required',
      'urn:openknowledge:error:invalid-origin',
    ];
    for (const t of tokens) {
      const result = ProblemTypeSchema.safeParse(t);
      expect(result.success).toBe(true);
    }
  });

  test('accepts local-operation URN tokens', () => {
    const tokens = [
      'urn:openknowledge:error:url-not-allowed',
      'urn:openknowledge:error:concurrent-operation',
    ];
    for (const t of tokens) {
      const result = ProblemTypeSchema.safeParse(t);
      expect(result.success).toBe(true);
    }
  });

  test('rejects relative-URI form (D38: URN form is canonical, not /errors/<kebab>)', () => {
    const result = ProblemTypeSchema.safeParse('/errors/malformed-upload');
    expect(result.success).toBe(false);
  });

  test('rejects bare kebab tokens (closed by policy, NG1)', () => {
    const result = ProblemTypeSchema.safeParse('malformed-upload');
    expect(result.success).toBe(false);
  });

  test('rejects undeclared URN tokens (closed by policy)', () => {
    const result = ProblemTypeSchema.safeParse('urn:openknowledge:error:undeclared-token');
    expect(result.success).toBe(false);
  });
});

describe('ProblemDetailsSchema', () => {
  const validProblem = {
    type: 'urn:openknowledge:error:malformed-upload' as const,
    title: 'The uploaded multipart payload is malformed.',
    status: 400,
  };

  test('parses a minimal valid problem (required fields only)', () => {
    const result = ProblemDetailsSchema.safeParse(validProblem);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('urn:openknowledge:error:malformed-upload');
      expect(result.data.title).toBe('The uploaded multipart payload is malformed.');
      expect(result.data.status).toBe(400);
    }
  });

  test('parses a fully-populated problem with instance and detail', () => {
    const result = ProblemDetailsSchema.safeParse({
      ...validProblem,
      instance: 'urn:uuid:01234567-89ab-4def-8123-456789abcdef',
      detail: 'busboy reported a parse error during upload.',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.instance).toBe('urn:uuid:01234567-89ab-4def-8123-456789abcdef');
      expect(result.data.detail).toBe('busboy reported a parse error during upload.');
    }
  });

  test('preserves unknown extension fields (RFC 9457 §3.2 / .loose())', () => {
    const result = ProblemDetailsSchema.safeParse({
      ...validProblem,
      errors: [{ field: 'parentDocName', message: 'required' }],
      documentation_url: 'https://example.com/docs/upload',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).errors).toBeDefined();
      expect((result.data as Record<string, unknown>).documentation_url).toBe(
        'https://example.com/docs/upload',
      );
    }
  });

  test('fails when title is missing', () => {
    const { title: _title, ...withoutTitle } = validProblem;
    const result = ProblemDetailsSchema.safeParse(withoutTitle);
    expect(result.success).toBe(false);
  });

  test('fails when title is empty string (D14: title required, non-empty)', () => {
    const result = ProblemDetailsSchema.safeParse({ ...validProblem, title: '' });
    expect(result.success).toBe(false);
  });

  test('fails when status is below 400 (errors only)', () => {
    const result = ProblemDetailsSchema.safeParse({ ...validProblem, status: 200 });
    expect(result.success).toBe(false);
  });

  test('fails when status is above 599 (HTTP status range)', () => {
    const result = ProblemDetailsSchema.safeParse({ ...validProblem, status: 600 });
    expect(result.success).toBe(false);
  });

  test('fails when status is not an integer', () => {
    const result = ProblemDetailsSchema.safeParse({ ...validProblem, status: 400.5 });
    expect(result.success).toBe(false);
  });

  test('fails when instance is a bare UUID without urn:uuid: prefix (RFC 9457 §3.1.6)', () => {
    const result = ProblemDetailsSchema.safeParse({
      ...validProblem,
      instance: '01234567-89ab-4def-8123-456789abcdef',
    });
    expect(result.success).toBe(false);
  });

  test('fails when instance has the prefix but malformed UUID body', () => {
    const result = ProblemDetailsSchema.safeParse({
      ...validProblem,
      instance: 'urn:uuid:not-a-uuid',
    });
    expect(result.success).toBe(false);
  });

  test('reads a problem type a newer server adds', () => {
    const result = ProblemDetailsSchema.safeParse({
      ...validProblem,
      type: 'urn:openknowledge:error:fictional-token',
    });
    expect(result.success).toBe(true);
  });

  test('fails when type is not a problem type URN', () => {
    const result = ProblemDetailsSchema.safeParse({ ...validProblem, type: 'fictional-token' });
    expect(result.success).toBe(false);
  });
});

describe('UploadAssetSuccessSchema', () => {
  test('parses a minimal valid success (src only)', () => {
    const result = UploadAssetSuccessSchema.safeParse({ src: 'attachments/photo.png' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.src).toBe('attachments/photo.png');
    }
  });

  test('parses a fully-populated success with dedup metadata', () => {
    const result = UploadAssetSuccessSchema.safeParse({
      src: 'photo.png',
      path: 'docs/photo.png',
      deduped: true,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.src).toBe('photo.png');
      expect(result.data.path).toBe('docs/photo.png');
      expect(result.data.deduped).toBe(true);
    }
  });

  test('preserves unknown fields for forward-compat (.loose())', () => {
    const result = UploadAssetSuccessSchema.safeParse({
      src: 'attachments/photo.png',
      future_field: 'new-server-value',
    });
    expect(result.success).toBe(true);
  });

  test('does NOT contain ok:true wrapper field (D22 success drops wrapper)', () => {
    const result = UploadAssetSuccessSchema.safeParse({ src: 'foo.png' });
    expect(result.success).toBe(true);
    expect(UploadAssetSuccessSchema.shape).not.toHaveProperty('ok');
  });

  test('fails when src is missing', () => {
    const result = UploadAssetSuccessSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  test('fails when src is empty', () => {
    const result = UploadAssetSuccessSchema.safeParse({ src: '' });
    expect(result.success).toBe(false);
  });

  test('fails when path is empty', () => {
    const result = UploadAssetSuccessSchema.safeParse({ src: 'foo.png', path: '' });
    expect(result.success).toBe(false);
  });
});

describe('fileOps capability surface', () => {
  test('the change-detection key set is exactly the schema shape, so a key added to the schema alone cannot go unnoticed', () => {
    expect([...FILE_OP_CAPABILITY_KEYS].sort()).toEqual(
      Object.keys(FileOpsCapabilitiesSchema.shape).sort(),
    );
  });

  test('the all-true constant answers every declared key, which is what makes the key set derivable', () => {
    expect([...FILE_OP_CAPABILITY_KEYS].sort()).toEqual(
      Object.keys(ALL_FILE_OPS_CAPABILITIES).sort(),
    );
  });

  test('rename, delete and duplicate are advertised per verb for asset rows', () => {
    expect(FILE_OP_CAPABILITY_KEYS).toContain('assetRename');
    expect(FILE_OP_CAPABILITY_KEYS).toContain('assetDelete');
    expect(FILE_OP_CAPABILITY_KEYS).toContain('assetDuplicate');
  });

  test('a server that predates asset duplicate still parses and grants no asset duplicate', () => {
    const legacy: Record<string, boolean> = {};
    for (const key of Object.keys(ALL_FILE_OPS_CAPABILITIES)) {
      if (key !== 'assetDuplicate') legacy[key] = true;
    }
    const parsed = FileOpsCapabilitiesSchema.safeParse(legacy);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.assetDuplicate).toBeUndefined();
    expect(parsed.data?.duplicate).toBe(true);
  });

  test('an older server that omits the per-verb keys still parses, so the whole envelope is not discarded', () => {
    const legacy: Record<string, boolean> = {};
    for (const key of Object.keys(ALL_FILE_OPS_CAPABILITIES)) {
      if (key !== 'assetRename' && key !== 'assetDelete') legacy[key] = true;
    }
    const parsed = FileOpsCapabilitiesSchema.safeParse(legacy);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.assetRename).toBeUndefined();
    expect(parsed.data?.assetDelete).toBeUndefined();
    expect(parsed.data?.rename).toBe(true);
  });

  test('a server that omits a pre-existing key is still refused, so the tolerance above is scoped', () => {
    const broken: Record<string, boolean> = { ...ALL_FILE_OPS_CAPABILITIES };
    delete broken.rename;
    expect(FileOpsCapabilitiesSchema.safeParse(broken).success).toBe(false);
  });
});

describe('asset problem types', () => {
  test('the naming refusal and the record-write refusal are registered', () => {
    expect(ProblemTypeSchema.safeParse('urn:openknowledge:error:asset-name-refused').success).toBe(
      true,
    );
    expect(
      ProblemTypeSchema.safeParse('urn:openknowledge:error:asset-record-write-failed').success,
    ).toBe(true);
  });

  test('an unregistered asset problem type is still refused, so the assertion above is not vacuous', () => {
    expect(ProblemTypeSchema.safeParse('urn:openknowledge:error:asset-made-up').success).toBe(
      false,
    );
  });
});

describe('ServerInfoSuccessSchema', () => {
  test('parses minimal response (only required serverInstanceId)', () => {
    expect(
      ServerInfoSuccessSchema.safeParse({
        serverInstanceId: 'srv-deadbeef-1234',
      }).success,
    ).toBe(true);
  });

  test('parses fully-populated response with branch + per-doc disk-ack SVs', () => {
    expect(
      ServerInfoSuccessSchema.safeParse({
        serverInstanceId: 'srv-abc',
        currentBranch: 'main',
        currentDiskAckSVs: { 'docs/intro': 'AAAAAA', 'docs/notes': 'BBBBBB' },
        fileOps: ALL_FILE_OPS_CAPABILITIES,
      }).success,
    ).toBe(true);
  });

  test('rejects empty serverInstanceId', () => {
    expect(ServerInfoSuccessSchema.safeParse({ serverInstanceId: '' }).success).toBe(false);
  });

  test('rejects missing serverInstanceId', () => {
    expect(ServerInfoSuccessSchema.safeParse({}).success).toBe(false);
  });

  test('rejects empty docName key in currentDiskAckSVs (record value contract)', () => {
    expect(
      ServerInfoSuccessSchema.safeParse({
        serverInstanceId: 'srv-abc',
        currentDiskAckSVs: { '': 'AAAAAA' },
      }).success,
    ).toBe(false);
  });

  test('rejects empty SV value in currentDiskAckSVs', () => {
    expect(
      ServerInfoSuccessSchema.safeParse({
        serverInstanceId: 'srv-abc',
        currentDiskAckSVs: { 'docs/intro': '' },
      }).success,
    ).toBe(false);
  });

  test('preserves unknown extension fields (.loose())', () => {
    const result = ServerInfoSuccessSchema.safeParse({
      serverInstanceId: 'srv-abc',
      futureField: 42,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).futureField).toBe(42);
    }
  });
});
