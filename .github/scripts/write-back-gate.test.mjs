import { describe, expect, test } from 'vitest';
import {
  classifyAttachment,
  compareVersions,
  composeEmailSubject,
  composeReply,
  contactEmailOrigin,
  evaluateFanIn,
  highestVersion,
  isInternalContactEmail,
  isOriginRepliableFrom,
  parseContactEmail,
  partitionAttachments,
  planIssueClose,
} from './write-back-gate.mjs';

const GH_ISSUE = 'https://github.com/inkeep/open-knowledge/issues/769';
const GH_PULL = 'https://github.com/example/project/pull/123';
const GH_COMMIT =
  'https://github.com/example/project/commit/abcd1234abcd1234abcd1234abcd1234abcd1234';
const DISCORD_THREAD = 'https://discord.com/channels/1111111111/2222222222/3333333333';
const SLACK_ARCHIVE = 'https://example.slack.com/archives/C0000000001/p1000000000000001';
const LINEAR_UPLOAD = 'https://uploads.linear.app/abc/def/diagnostics.zip';

describe('attachment classification', () => {
  test('a GitHub issue is a repliable origin', () => {
    const c = classifyAttachment(GH_ISSUE);
    expect(c.kind).toBe('repliable-origin');
    expect(c.channel).toBe('github-issue');
    expect(c).toMatchObject({ owner: 'inkeep', repo: 'open-knowledge', number: 769 });
  });

  test('a Discord thread permalink is a repliable origin carrying the thread id', () => {
    const c = classifyAttachment(DISCORD_THREAD);
    expect(c.kind).toBe('repliable-origin');
    expect(c.channel).toBe('discord-thread');
    expect(c.threadId).toBe('2222222222');
  });

  test('a Discord permalink with no message segment still yields the thread', () => {
    const c = classifyAttachment('https://discord.com/channels/1111111111/2222222222');
    expect(c.channel).toBe('discord-thread');
    expect(c.threadId).toBe('2222222222');
  });

  test('a Slack archive link is an origin with nowhere to reply, so the caller can skip and warn', () => {
    const c = classifyAttachment(SLACK_ARCHIVE);
    expect(c.kind).toBe('unrepliable-origin');
    expect(c.channel).toBe('slack-archive');
  });

  test('a Linear upload is evidence on the ticket, not a place anyone is waiting', () => {
    const c = classifyAttachment(LINEAR_UPLOAD);
    expect(c.kind).toBe('evidence');
    expect(c.channel).toBe('linear-upload');
  });

  test('evidence is neither an origin nor a fix reference when the buckets are split', () => {
    const parts = partitionAttachments([LINEAR_UPLOAD, GH_ISSUE, GH_PULL]);
    expect(parts.evidence.map((e) => e.url)).toEqual([LINEAR_UPLOAD]);
    expect(parts.origins.map((o) => o.url)).toEqual([GH_ISSUE]);
    expect(parts.unrepliable).toEqual([]);
    expect(parts.fixReferences.map((f) => f.url)).toEqual([GH_PULL]);
  });

  test('a GitHub pull request is a fix reference and never an origin', () => {
    const c = classifyAttachment(GH_PULL);
    expect(c.kind).toBe('fix-reference');
    expect(c.channel).toBe('pull-request');
    expect(c.number).toBe(123);
  });

  test('a GitHub commit is a fix reference and never an origin', () => {
    const c = classifyAttachment(GH_COMMIT);
    expect(c.kind).toBe('fix-reference');
    expect(c.channel).toBe('commit');
    expect(c.sha).toBe('abcd1234abcd1234abcd1234abcd1234abcd1234');
  });

  test('an unrecognized link is unknown rather than guessed at', () => {
    expect(classifyAttachment('https://example.com/whatever').kind).toBe('unknown');
    expect(classifyAttachment('').kind).toBe('unknown');
    expect(classifyAttachment(null).kind).toBe('unknown');
  });

  test('a ticket carrying only fix-side links produces no origin at all', () => {
    const { origins, fixReferences } = partitionAttachments([GH_PULL, GH_COMMIT]);
    expect(origins).toEqual([]);
    expect(fixReferences.map((f) => f.channel)).toEqual(['pull-request', 'commit']);
  });

  test('a ticket carrying only commit attachments still yields a usable fix reference', () => {
    const commits = Array.from(
      { length: 7 },
      (_, i) => `https://github.com/example/project/commit/${String(i + 1).repeat(40)}`,
    );
    const { fixReferences } = partitionAttachments(commits);
    expect(fixReferences.length).toBe(7);
    expect(fixReferences[0].channel).toBe('commit');
  });

  test('pull requests sort ahead of commits so the merge-commit hop is preferred', () => {
    const { fixReferences } = partitionAttachments([GH_COMMIT, GH_PULL]);
    expect(fixReferences.map((f) => f.channel)).toEqual(['pull-request', 'commit']);
  });

  test('a mixed ticket separates the repliable origin from the unrepliable one', () => {
    const { origins, unrepliable, fixReferences } = partitionAttachments([
      GH_PULL,
      DISCORD_THREAD,
      SLACK_ARCHIVE,
    ]);
    expect(origins.map((o) => o.channel)).toEqual(['discord-thread']);
    expect(unrepliable.map((o) => o.channel)).toEqual(['slack-archive']);
    expect(fixReferences.map((f) => f.channel)).toEqual(['pull-request']);
  });
});

describe('version ordering', () => {
  test('versions compare numerically, not as strings', () => {
    expect(compareVersions('v0.36.0', 'v0.35.2')).toBeGreaterThan(0);
    expect(compareVersions('0.9.0', '0.36.0')).toBeLessThan(0);
    expect(compareVersions('v1.0.0', '1.0.0')).toBe(0);
  });

  test('the highest of a set is returned without its leading v', () => {
    expect(highestVersion(['v0.35.2', 'v0.36.0', 'v0.35.6'])).toBe('0.36.0');
  });

  test('a value that is not a version throws rather than sorting arbitrarily', () => {
    expect(() => compareVersions('latest', '1.0.0')).toThrow(/not a version/);
  });
});

describe('fan-in gate', () => {
  const versionsFrom = (map) => (node) => map[node.identifier] ?? null;
  const node = (identifier, stateType, labels = ['Bug']) => ({ identifier, stateType, labels });

  const evaluate = (overrides) => {
    const logs = [];
    const result = evaluateFanIn({ log: (m) => logs.push(m), ...overrides });
    return { ...result, logs };
  };

  test('every descendant completed and resolvable notifies with the coverage set', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started', ['Bug', 'ok:intake']),
      descendants: [node('PRD-7398', 'completed'), node('PRD-7403', 'completed', [])],
      resolveVersion: versionsFrom({ 'PRD-7398': 'v0.35.2', 'PRD-7403': 'v0.36.0' }),
    });
    expect(r.decision).toBe('notify');
    expect(r.coverage).toEqual(['PRD-7398', 'PRD-7403']);
  });

  test('the selected version is the highest contributor by numeric semver', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7398', 'completed'), node('PRD-7403', 'completed')],
      resolveVersion: versionsFrom({ 'PRD-7398': 'v0.36.0', 'PRD-7403': 'v0.35.2' }),
    });
    expect(r.version).toBe('0.36.0');
  });

  test('an outstanding descendant withholds and is named', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7398', 'completed'), node('PRD-7400', 'unstarted')],
      resolveVersion: versionsFrom({ 'PRD-7398': 'v0.36.0' }),
    });
    expect(r.decision).toBe('withhold');
    expect(r.blocking).toEqual(['PRD-7400']);
    expect(r.logs.some((m) => m.includes('PRD-7400'))).toBe(true);
  });

  test('a ticket with no children is evaluated alone rather than failing', () => {
    const r = evaluate({
      ticket: node('PRD-7539', 'completed', ['Bug', 'ok:platform']),
      descendants: [],
      resolveVersion: versionsFrom({ 'PRD-7539': 'v0.36.0' }),
    });
    expect(r.decision).toBe('notify');
    expect(r.coverage).toEqual(['PRD-7539']);
    expect(r.version).toBe('0.36.0');
  });

  test('a canceled descendant neither blocks nor contributes', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7398', 'completed'), node('PRD-7402', 'canceled')],
      resolveVersion: versionsFrom({ 'PRD-7398': 'v0.36.0' }),
    });
    expect(r.decision).toBe('notify');
    expect(r.coverage).toEqual(['PRD-7398']);
    expect(r.neutral).toEqual(['PRD-7402']);
  });

  test('an open unlabelled descendant withholds, which gating on the Bug label would have missed', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started', ['Bug', 'ok:intake']),
      descendants: [
        node('PRD-7398', 'completed'),
        node('PRD-7399', 'completed'),
        node('PRD-7400', 'completed'),
        node('PRD-7401', 'unstarted', []),
        node('PRD-7402', 'completed'),
        node('PRD-7403', 'completed', []),
      ],
      resolveVersion: () => 'v0.36.0',
    });
    expect(r.decision).toBe('withhold');
    expect(r.blocking).toEqual(['PRD-7401']);
  });

  test('unlabelled descendants are listed so the triage gap is observable rather than silent', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7401', 'unstarted', []), node('PRD-7403', 'completed', [])],
      resolveVersion: () => 'v0.36.0',
    });
    expect(r.unlabelledDescendants).toEqual(['PRD-7401', 'PRD-7403']);
    expect(r.logs.some((m) => m.startsWith('::notice::') && m.includes('no labels'))).toBe(true);
  });

  test('a completed descendant whose version cannot be derived withholds rather than assuming it shipped', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7398', 'completed'), node('PRD-7403', 'completed')],
      resolveVersion: versionsFrom({ 'PRD-7398': 'v0.36.0' }),
    });
    expect(r.decision).toBe('withhold');
    expect(r.blocking).toEqual(['PRD-7403']);
    expect(r.unresolved).toEqual(['PRD-7403']);
  });

  test('an open descendant is blocking but not reported as unresolvable', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7400', 'unstarted')],
      resolveVersion: () => 'v0.36.0',
    });
    expect(r.blocking).toEqual(['PRD-7400']);
    expect(r.unresolved).toEqual([]);
  });

  test('a tree whose only descendants are canceled withholds rather than notifying about nothing', () => {
    const r = evaluate({
      ticket: node('PRD-7394', 'started'),
      descendants: [node('PRD-7402', 'canceled')],
      resolveVersion: () => 'v0.36.0',
    });
    expect(r.decision).toBe('withhold');
    expect(r.coverage).toEqual([]);
  });

  test('a missing ticket or resolver is a wiring error and throws rather than deciding', () => {
    expect(() => evaluateFanIn({ ticket: null, resolveVersion: () => null })).toThrow(/identifier/);
    expect(() => evaluateFanIn({ ticket: { identifier: 'PRD-1' } })).toThrow(/resolveVersion/);
  });
});

describe('issue close decision', () => {
  const carrier = (identifier, stateType) => ({ identifier, stateType });

  test('an open issue closes when the canonical shipped and its synced ticket is a duplicate', () => {
    expect(
      planIssueClose({
        issueState: 'open',
        carriers: [carrier('PRD-8204', 'completed'), carrier('PRD-8646', 'duplicate')],
      }),
    ).toEqual({ close: true, reason: null, open: [] });
  });

  test('a canceled carrier is resolved, like the canceled descendant the fan-in gate passes over', () => {
    expect(
      planIssueClose({
        issueState: 'open',
        carriers: [carrier('PRD-1', 'completed'), carrier('PRD-2', 'canceled')],
      }).close,
    ).toBe(true);
  });

  test('any carrier still carrying work keeps the issue open and is named', () => {
    expect(
      planIssueClose({
        issueState: 'open',
        carriers: [
          carrier('PRD-3', 'triage'),
          carrier('PRD-1', 'completed'),
          carrier('PRD-2', 'started'),
        ],
      }),
    ).toEqual({ close: false, reason: 'open-carrier', open: ['PRD-2', 'PRD-3'] });
  });

  test('a carrier whose state could not be read keeps the issue open', () => {
    expect(
      planIssueClose({
        issueState: 'open',
        carriers: [carrier('PRD-1', 'completed'), { identifier: undefined, stateType: undefined }],
      }),
    ).toMatchObject({ close: false, reason: 'open-carrier', open: ['an unreadable ticket'] });
  });

  test('an issue that is already closed is never closed again, whatever its carriers say', () => {
    expect(
      planIssueClose({ issueState: 'closed', carriers: [carrier('PRD-1', 'completed')] }),
    ).toMatchObject({ close: false, reason: 'already-closed' });
  });

  test('anything but an open issue, such as a pull request, is never closed', () => {
    expect(
      planIssueClose({ issueState: 'pull-request', carriers: [carrier('PRD-1', 'completed')] }),
    ).toMatchObject({ close: false, reason: 'not-an-open-issue' });
  });

  test('no carrier at all is a lookup that missed, not permission to close', () => {
    expect(planIssueClose({ issueState: 'open', carriers: [] })).toMatchObject({
      close: false,
      reason: 'no-carrier',
    });
  });

  test('a carrier list known to be partial never closes', () => {
    expect(
      planIssueClose({
        issueState: 'open',
        carriers: [carrier('PRD-1', 'completed')],
        carriersComplete: false,
      }),
    ).toMatchObject({ close: false, reason: 'carriers-truncated' });
  });
});

describe('reply composition', () => {
  const CHANGESET_BODY =
    'Honor backslash escapes in the markdown promoters.\n\nTyping `\\==not a highlight\\==` now stays literal instead of turning into a highlight.';
  const changesetFrom = (body) => ({ title: body.split('\n')[0].trim(), body });
  const CHANGESET = changesetFrom(CHANGESET_BODY);

  const compose = (overrides = {}) =>
    composeReply({
      changeset: CHANGESET,
      version: 'v0.36.0',
      originChannel: 'github-issue',
      ...overrides,
    });

  test('the reply names the version', () => {
    expect(compose()).toContain('v0.36.0');
  });

  test('the changeset prose is never quoted into the reply', () => {
    const text = compose();
    expect(text).not.toContain('stays literal instead of turning into a highlight');
    expect(text).not.toContain(CHANGESET.title);
  });

  test('a multi-paragraph changeset reaches the reader as a link, not as paragraphs', () => {
    const text = compose({
      changeset: changesetFrom(
        'Messages you send now carry their own actions:\n\n- Resend to a different agent.\n- Copy and edit.',
      ),
    });
    expect(text).not.toContain('Messages you send now carry their own actions:');
    expect(text).not.toContain('Resend to a different agent.');
    expect(text).toContain(
      '[the release page](https://github.com/inkeep/openknowledge/releases/tag/v0.36.0)',
    );
  });

  test('the reply links the verified published release instead of promising a pending upload', () => {
    expect(compose()).toContain('/releases/tag/v0.36.0');
    expect(compose({ channel: 'beta', version: 'v0.36.0-beta.1' })).toContain(
      '/releases/tag/v0.36.0-beta.1',
    );
  });

  test('the reply lists every contributing ticket in sorted order', () => {
    const text = compose({ coverage: ['PRD-7403', 'PRD-7398', 'PRD-7400'] });
    expect(text).toContain('Covers PRD-7398, PRD-7400, PRD-7403.');
  });

  test('a single-ticket report still gets its coverage line', () => {
    expect(compose({ coverage: ['PRD-7539'] })).toContain('Covers PRD-7539.');
  });

  test('the publication boundary makes upload hedges obsolete', () => {
    expect(compose()).not.toContain('once the release finishes publishing');
    expect(compose({ channel: 'beta', version: 'v0.36.0-beta.1' })).not.toContain(
      "once the beta's installers have finished uploading",
    );
  });

  test('the update instruction is channel-appropriate', () => {
    const gh = compose({ originChannel: 'github-issue' });
    const discord = compose({ originChannel: 'discord-thread' });
    expect(gh).toContain(
      '[the release page](https://github.com/inkeep/openknowledge/releases/tag/v0.36.0)',
    );
    expect(discord).toContain('<https://github.com/inkeep/openknowledge/releases/tag/v0.36.0>');
  });

  test('the update instruction names the desktop app and nothing else', () => {
    for (const originChannel of ['github-issue', 'discord-thread']) {
      const text = compose({ originChannel });
      expect(text).toContain('update to the latest desktop app');
      expect(text).not.toContain('npm install');
    }
  });

  test('a one-line changeset still composes, since a changeset is what gates the reply', () => {
    const text = compose({ changeset: changesetFrom('Fix the thing') });
    expect(text).not.toBeNull();
    expect(text).not.toContain('Fix the thing');
  });

  test('an empty body and title refuses to compose rather than emitting a blank reply', () => {
    expect(compose({ changeset: { title: '', body: '' } })).toBeNull();
    expect(compose({ changeset: {} })).toBeNull();
  });

  test('a missing version throws rather than composing a reply that names nothing', () => {
    expect(() => compose({ version: null })).toThrow(/derived version/);
    expect(() => compose({ version: 'latest' })).toThrow(/derived version/);
  });

  test('a pathological changeset body cannot inflate the reply past a Discord message', () => {
    const text = compose({ changeset: changesetFrom('x'.repeat(5000)), coverage: ['PRD-1'] });
    expect(text.length).toBeLessThan(2000);
    expect(text).not.toContain('xxx');
  });

  test('no internal ticket detail reaches the composed reply', () => {
    const candidate = {
      identifier: 'PRD-7539',
      title: 'INTERNAL escalation for Contoso, blocked on unreleased auth rewrite',
      assigneeName: 'Dana Internal',
      customerName: 'Contoso Corp',
      unreleasedWorkNote: 'depends on the unshipped v0.40 auth rewrite',
      changeset: CHANGESET,
      version: 'v0.36.0',
      coverage: ['PRD-7539'],
      originChannel: 'github-issue',
    };

    const text = composeReply({
      changeset: candidate.changeset,
      version: candidate.version,
      originChannel: candidate.originChannel,
      coverage: candidate.coverage,
    });

    for (const secret of [
      candidate.title,
      candidate.assigneeName,
      candidate.customerName,
      candidate.unreleasedWorkNote,
      'INTERNAL',
      'Contoso',
      'Dana',
      'unreleased',
      'unshipped',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test('the composer redacts extraneous fields rather than trusting the caller to omit them', () => {
    const text = composeReply({
      changeset: CHANGESET,
      version: '0.36.0',
      originChannel: 'github-issue',
      coverage: ['PRD-7539'],
      title: 'INTERNAL leak attempt',
      assigneeName: 'Dana Internal',
    });
    expect(text).not.toContain('INTERNAL');
    expect(text).not.toContain('Dana');
  });
});

describe('origin remit', () => {
  const issue = (owner, repo) => ({ channel: 'github-issue', owner, repo });

  test('an issue in this repo is repliable and one anywhere else is not', () => {
    expect(isOriginRepliableFrom(issue('inkeep', 'open-knowledge'), 'inkeep/openknowledge')).toBe(
      true,
    );
    expect(isOriginRepliableFrom(issue('inkeep', 'agents'), 'inkeep/openknowledge')).toBe(false);
    expect(isOriginRepliableFrom(issue('someone', 'fork'), 'inkeep/openknowledge')).toBe(false);
  });

  test('an issue filed under either name of the renamed public repository is in this repo', () => {
    expect(isOriginRepliableFrom(issue('inkeep', 'openknowledge'), 'inkeep/openknowledge')).toBe(
      true,
    );
    expect(isOriginRepliableFrom(issue('inkeep', 'openknowledge'), 'inkeep/open-knowledge')).toBe(
      true,
    );
    expect(isOriginRepliableFrom(issue('inkeep', 'open-knowledge'), 'inkeep/open-knowledge')).toBe(
      true,
    );
  });

  test('the comparison ignores case, because GitHub slugs are not case sensitive', () => {
    expect(isOriginRepliableFrom(issue('Inkeep', 'Open-Knowledge'), 'inkeep/openknowledge')).toBe(
      true,
    );
  });

  test('a Discord thread is repliable regardless of repo, and an unknown repo makes nothing repliable', () => {
    expect(isOriginRepliableFrom({ channel: 'discord-thread', threadId: '1' }, '')).toBe(true);
    expect(isOriginRepliableFrom(issue('inkeep', 'open-knowledge'), '')).toBe(false);
    expect(isOriginRepliableFrom(undefined, 'inkeep/openknowledge')).toBe(false);
  });
});

describe('prerelease ordering', () => {
  test('a beta ranks below the stable that supersedes it', () => {
    expect(compareVersions('0.59.0-beta.9', '0.59.0')).toBeLessThan(0);
    expect(compareVersions('0.59.0', '0.59.0-beta.9')).toBeGreaterThan(0);
  });

  test('betas of one cycle order numerically, not as strings', () => {
    expect(compareVersions('0.59.0-beta.2', '0.59.0-beta.10')).toBeLessThan(0);
  });

  test('the highest across a fan-in spanning both channels is the stable', () => {
    expect(highestVersion(['0.59.0-beta.9', '0.59.0', '0.58.1'])).toBe('0.59.0');
  });
});

describe('the two channels say different things', () => {
  const changeset = {
    title: 'Configurable auto-sync cadence',
    body: 'Auto-sync cadence is now configurable.',
  };

  test('a stable reply claims the fix is out and points at the current app', () => {
    const text = composeReply({ changeset, version: '0.59.1', originChannel: 'github-issue' });
    expect(text).toContain('This shipped in OpenKnowledge v0.59.1.');
    expect(text).toContain('update to the latest desktop app');
    expect(text).not.toMatch(/beta/i);
  });

  test('a beta reply names the beta, does not claim the default channel, and promises the follow-up', () => {
    const text = composeReply({
      changeset,
      version: '0.59.0-beta.2',
      originChannel: 'github-issue',
      channel: 'beta',
    });
    expect(text).toContain('v0.59.0-beta.2');
    expect(text).toContain('available in OpenKnowledge beta');
    expect(text).toContain('follow up here');
    expect(text).not.toContain('update to the latest');
    expect(text).toContain('download the beta');
    expect(text).not.toMatch(/available now|download it now/i);
    expect(text).not.toContain('installers have finished uploading');
  });

  test('a Discord beta reply wraps the URL so it does not expand into an embed', () => {
    const text = composeReply({
      changeset,
      version: '0.59.0-beta.2',
      originChannel: 'discord-thread',
      channel: 'beta',
    });
    expect(text).toContain('<https://github.com/inkeep/openknowledge/releases/tag/v0.59.0-beta.2>');
  });

  test('a channel that is neither refuses rather than composing a reply in the wrong voice', () => {
    expect(() =>
      composeReply({
        changeset,
        version: '0.59.1',
        originChannel: 'github-issue',
        channel: 'nightly',
      }),
    ).toThrow(/channel/);
  });

  test('a beta version is a version composeReply accepts', () => {
    expect(() =>
      composeReply({ changeset, version: 'nonsense', originChannel: 'github-issue' }),
    ).toThrow(/derived version/);
  });
});

describe('the contact email an intake report carries', () => {
  const intake = (contactLine, note = 'It froze.') =>
    [
      'Automated intake from the in-app OpenKnowledge bug reporter.',
      '',
      '* Level: full',
      '* App version: 0.88.6',
      ...(contactLine === null ? [] : [contactLine]),
      '',
      '**User note:**',
      '',
      '```',
      note,
      '```',
    ].join('\n');

  test('the address is read from the form Linear stores, an autolinked bullet', () => {
    expect(
      parseContactEmail(intake('* Contact email: [jo@example.com](<mailto:jo@example.com>)')),
    ).toBe('jo@example.com');
  });

  test('the address is read from the plain line the intake writes', () => {
    expect(parseContactEmail(intake('- Contact email: jo@example.com'))).toBe('jo@example.com');
  });

  test('the mailto target wins over link text Linear escaped', () => {
    expect(
      parseContactEmail(
        intake('* Contact email: [jo\\_lee@example.com](<mailto:jo_lee@example.com>)'),
      ),
    ).toBe('jo_lee@example.com');
  });

  test('a report without the line has no contact email', () => {
    expect(parseContactEmail(intake(null))).toBeNull();
    expect(parseContactEmail('')).toBeNull();
    expect(parseContactEmail(undefined)).toBeNull();
  });

  test('an address typed into the note is never mistaken for the contact field', () => {
    expect(parseContactEmail(intake(null, '- Contact email: someone-else@example.com'))).toBeNull();
  });

  test('prose that mentions the field without an address yields nothing', () => {
    expect(parseContactEmail('Bug reports now carry an optional Contact email: field.')).toBeNull();
    expect(parseContactEmail('- Contact email: (none)')).toBeNull();
  });

  test('every Inkeep domain is internal, and nothing else is', () => {
    expect(isInternalContactEmail('dev@inkeep.com')).toBe(true);
    expect(isInternalContactEmail('Dev@Mail.Inkeep.COM')).toBe(true);
    expect(isInternalContactEmail('dev@inkeep.ai')).toBe(true);
    expect(isInternalContactEmail('dev@notinkeep.com')).toBe(false);
    expect(isInternalContactEmail('inkeep@example.com')).toBe(false);
  });

  test('an email origin is keyed by its mailto url and remembers the report it came from', () => {
    expect(contactEmailOrigin('jo@example.com', 'PRD-9')).toEqual({
      kind: 'repliable-origin',
      channel: 'email',
      url: 'mailto:jo@example.com',
      address: 'jo@example.com',
      reportIdentifier: 'PRD-9',
      reportKind: 'bug-report',
    });
  });
});

describe('an emailed reply', () => {
  const changeset = { title: 'Fix', body: 'Fix the download.' };

  test('says how to update without assuming the desktop app, and leaves out internal tickets', () => {
    const text = composeReply({
      changeset,
      version: '0.89.0',
      originChannel: 'email',
      coverage: ['PRD-1'],
    });
    expect(text).toContain('get the latest OpenKnowledge');
    expect(text).toContain('Thanks for telling us.');
    expect(text).not.toContain('Thanks for the report');
    expect(text).not.toContain('desktop app');
    expect(text).not.toContain('Covers');
  });

  test('names the release by a bare URL, since a mail client does not render markdown', () => {
    const text = composeReply({ changeset, version: '0.89.0', originChannel: 'email' });
    expect(text).toContain('https://github.com/inkeep/openknowledge/releases/tag/v0.89.0');
    expect(text).not.toContain('](');
    expect(text).not.toContain('<https://');
  });

  test('a beta email promises a second email rather than a reply "here"', () => {
    const text = composeReply({
      changeset,
      version: '0.89.0-beta.1',
      originChannel: 'email',
      channel: 'beta',
    });
    expect(text).toContain('email you again');
    expect(text).not.toContain('follow up here');
  });

  test('says why the reader is getting it', () => {
    const text = composeReply({ changeset, version: '0.89.0', originChannel: 'email' });
    expect(text).toContain(
      'left this address when you sent the OpenKnowledge team a report or feedback',
    );
  });

  test('the subject names the report and the release, and a correction says so', () => {
    expect(
      composeEmailSubject({ identifier: 'PRD-10089', version: '0.89.0', channel: 'stable' }),
    ).toBe('Your OpenKnowledge report PRD-10089 is fixed in v0.89.0');
    expect(
      composeEmailSubject({ identifier: 'PRD-10089', version: '0.89.0-beta.1', channel: 'beta' }),
    ).toBe('A fix for your OpenKnowledge report PRD-10089 is in beta v0.89.0-beta.1');
    expect(
      composeEmailSubject({
        identifier: 'PRD-10089',
        version: '0.89.0',
        channel: 'stable',
        correction: true,
      }),
    ).toBe('Correction: your OpenKnowledge report PRD-10089 is fixed in v0.89.0');
    expect(
      composeEmailSubject({ identifier: 'PRD-1', version: '0.89.0', reportKind: 'feedback' }),
    ).toBe('What you told us about OpenKnowledge is fixed in v0.89.0');
    expect(
      composeEmailSubject({
        identifier: 'PRD-1',
        version: '0.89.0-beta.1',
        channel: 'beta',
        reportKind: 'feedback',
      }),
    ).toBe('A fix for what you told us about OpenKnowledge is in beta v0.89.0-beta.1');
  });
});
