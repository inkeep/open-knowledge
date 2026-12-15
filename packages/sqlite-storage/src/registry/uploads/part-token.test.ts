import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  seedUploadBeforeAgentFields,
  UPLOAD_BEFORE_AGENT_FIELDS,
} from '../../db/agent-upload-fields-scenario.test-helper.ts';
import { applyLocalBrainMigrations } from '../../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry.ts';
import type { UploadPartTokenRecord } from './upload-records.ts';

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-upload-part-token-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
  await seedUploadBeforeAgentFields(db, brainId);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test.each([
  ['an account-scoped token with no grant', {}],
  ['a token issued under a grant', { grantId: 'grant-1' }],
] as const)('%s round-trips through the upload record', async (_, grant) => {
  const token: UploadPartTokenRecord = {
    hash: 'h'.repeat(64),
    expiresAt: 1_900_000_000_000,
    subject: 'agent-subject',
    ownerId: 'principal',
    ...grant,
  };

  const issued = await registry.replaceUploadPartToken(UPLOAD_BEFORE_AGENT_FIELDS.upload_id, token);

  expect(issued.kind).toBe('issued');
  expect((await registry.readUploadByPartTokenHash(token.hash))?.partToken).toEqual(token);
  expect((await registry.readUpload(UPLOAD_BEFORE_AGENT_FIELDS.upload_id))?.partToken).toEqual(
    token,
  );
});
