import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  MissingOpenKnowledgeConfigError,
  missingOpenKnowledgeConfigMessage,
} from './missing-openknowledge-config-error.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('MissingOpenKnowledgeConfigError', () => {
  test('carries the canonical message verbatim for both kinds', () => {
    const a = new MissingOpenKnowledgeConfigError('openknowledge-dir', '/tmp/proj-a');
    const b = new MissingOpenKnowledgeConfigError('config', '/tmp/proj-b');
    expect(a.message).toBe(missingOpenKnowledgeConfigMessage());
    expect(b.message).toBe(missingOpenKnowledgeConfigMessage());
  });

  test('tells a Stable user to run openknowledge brains create_local', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(new MissingOpenKnowledgeConfigError('openknowledge-dir', '/tmp/proj').message).toBe(
      'OpenKnowledge config not found at .openknowledge/config.yml. Run openknowledge brains create_local --op.source existing --op.folder . to scaffold OpenKnowledge in this directory.',
    );
  });

  test('tells a Beta user to run openknowledge-beta brains create_local', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(new MissingOpenKnowledgeConfigError('openknowledge-dir', '/tmp/proj').message).toBe(
      'OpenKnowledge config not found at .openknowledge/config.yml. Run openknowledge-beta brains create_local --op.source existing --op.folder . to scaffold OpenKnowledge in this directory.',
    );
  });

  test('discriminator + projectDir are queryable as readonly fields', () => {
    const e = new MissingOpenKnowledgeConfigError('config', '/tmp/proj');
    expect(e.kind).toBe('config');
    expect(e.projectDir).toBe('/tmp/proj');
    expect(e.name).toBe('MissingOpenKnowledgeConfigError');
  });

  test('forwards `cause` to the Error options bag', () => {
    const cause = new Error('underlying');
    const e = new MissingOpenKnowledgeConfigError('openknowledge-dir', '/tmp/proj', { cause });
    expect(e.cause).toBe(cause);
  });
});
