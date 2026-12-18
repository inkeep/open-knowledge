import { describe, expect, test } from 'vitest';
import {
  type CommentFileMention,
  commentAgentMentionToken,
  commentFileToken,
  commentMentionToken,
  escapeCommentTokenText,
  parseCommentTokens,
  rewriteCommentFileLinks,
  serializeCommentDraft,
} from './mention-tokens.ts';
import { CommentMentionSchema } from './v1-contract.ts';

const userId = 'usr_7km2xp9qa4ls';

describe('comment mention tokens', () => {
  test('serializes selected names as IDs while leaving ordinary names unbound', () => {
    const body = 'Ask @Mike, then @Mike again';
    const stored = serializeCommentDraft(body, [{ userId, start: 4, end: 9 }]);
    expect(stored).toBe(`Ask <@${userId}>, then @Mike again`);
    expect(parseCommentTokens(stored)).toEqual([
      { kind: 'text', text: 'Ask ' },
      { kind: 'mention', text: commentMentionToken(userId), userId },
      { kind: 'text', text: ', then @Mike again' },
    ]);
  });

  test('preserves literal token-shaped text without turning it into a mention', () => {
    const literal = `Show <@${userId}> in an example`;
    const stored = serializeCommentDraft(literal, []);
    expect(stored).toBe(`Show \\<@${userId}> in an example`);
    expect(parseCommentTokens(stored)).toEqual([{ kind: 'text', text: literal }]);
  });

  test('keeps backslashes next to selected mentions and literal token text', () => {
    const body = `Path \\@Mike and literal \\<@${userId}>`;
    const mentionStart = body.indexOf('@Mike');
    const stored = serializeCommentDraft(body, [
      { userId, start: mentionStart, end: mentionStart + '@Mike'.length },
    ]);
    expect(stored).toBe(`Path \\\\<@${userId}> and literal \\\\\\<@${userId}>`);
    expect(parseCommentTokens(stored)).toEqual([
      { kind: 'text', text: 'Path \\' },
      { kind: 'mention', text: commentMentionToken(userId), userId },
      { kind: 'text', text: ` and literal \\<@${userId}>` },
    ]);
    expect(parseCommentTokens(serializeCommentDraft('C:\\\\temp', []))).toEqual([
      { kind: 'text', text: 'C:\\\\temp' },
    ]);
    for (let count = 0; count <= 3; count += 1) {
      const prefix = `Path ${'\\'.repeat(count)}`;
      const selected = `${prefix}@Mike`;
      expect(
        parseCommentTokens(
          serializeCommentDraft(selected, [{ userId, start: prefix.length, end: selected.length }]),
        ),
      ).toEqual([
        { kind: 'text', text: prefix },
        { kind: 'mention', text: commentMentionToken(userId), userId },
      ]);
      const literal = `${prefix}<@${userId}>`;
      expect(parseCommentTokens(serializeCommentDraft(literal, []))).toEqual([
        { kind: 'text', text: literal },
      ]);
    }
  });

  test('rejects malformed tokens and invalid selected ranges', () => {
    expect(parseCommentTokens('<@principal-bad>')).toBeNull();
    expect(parseCommentTokens(`<@${userId}`)).toBeNull();
    expect(parseCommentTokens('<@has-hyphen>')).toBeNull();
    expect(parseCommentTokens('<@123e4567-e89b-42d3-a456>')).toBeNull();
    expect(() => serializeCommentDraft('hello', [{ userId, start: 0, end: 6 }])).toThrow();
  });

  test.each([
    '7Km2xP9Qa4Ls',
    '123e4567-e89b-42d3-a456-426614174000',
    'local-123e4567-e89b-42d3-a456-426614174000',
    'usr_7Km2xp9qa4ls',
    'agt_7km2xp9qa4ls',
    'usr_7km2xp9qa4l',
    'usr_7km2xp9qa4lsx',
  ])('rejects unsupported user identity %s', (id) => {
    expect(() => commentMentionToken(id)).toThrow('Invalid comment user ID');
    expect(parseCommentTokens(`<@${id}>`)).toBeNull();
  });

  test('rejects the retired mention wrapper even around a valid new ID', () => {
    expect(parseCommentTokens(`<@u:${userId}>`)).toBeNull();
  });
});

describe('agent mention tokens', () => {
  test('parse beside text, person and file parts', () => {
    const body = `Ask <@a:codex-acp> and <@${userId}> about [Plan](/docs/plan.md)`;
    expect(parseCommentTokens(body)).toEqual([
      { kind: 'text', text: 'Ask ' },
      { kind: 'agent', text: '<@a:codex-acp>', agentId: 'codex-acp' },
      { kind: 'text', text: ' and ' },
      { kind: 'mention', text: `<@${userId}>`, userId },
      { kind: 'text', text: ' about ' },
      {
        kind: 'file',
        format: 'markdown',
        text: '[Plan](/docs/plan.md)',
        target: 'docs/plan.md',
        alias: 'Plan',
        anchor: null,
      },
    ]);
  });

  test('accept registry-style ids from one to 64 characters', () => {
    for (const id of ['a', 'claude-acp', 'github-copilot-cli', 'qwen_code', '9'.repeat(64)]) {
      expect(commentAgentMentionToken(id)).toBe(`<@a:${id}>`);
      expect(parseCommentTokens(`<@a:${id}>`)).toEqual([
        { kind: 'agent', text: `<@a:${id}>`, agentId: id },
      ]);
    }
  });

  test('reject empty, malformed and over-long ids', () => {
    for (const id of ['', 'Codex', 'codex acp', '-codex', '_codex', 'codex.acp', 'a'.repeat(65)]) {
      expect(parseCommentTokens(`Ask <@a:${id}> now`), id).toBeNull();
      expect(() => commentAgentMentionToken(id), id).toThrow('Invalid comment agent ID');
    }
  });

  test('still reject every other unknown token kind', () => {
    expect(parseCommentTokens('<@x:codex-acp>')).toBeNull();
    expect(parseCommentTokens('<@codex-acp>')).toBeNull();
    expect(parseCommentTokens('<@a:codex-acp')).toBeNull();
  });

  test('a picked agent is stored by its id beside picked people, not by the name shown', () => {
    const body = 'Codex, ask Mike';
    const stored = serializeCommentDraft(body, [
      { kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 },
      { userId, start: 11, end: 15 },
    ]);
    expect(stored).toBe(`<@a:codex-acp>, ask <@${userId}>`);
    expect(parseCommentTokens(stored)).toEqual([
      { kind: 'agent', text: '<@a:codex-acp>', agentId: 'codex-acp' },
      { kind: 'text', text: ', ask ' },
      { kind: 'mention', text: `<@${userId}>`, userId },
    ]);
  });

  test('a picked agent whose id is outside the mention grammar is refused', () => {
    expect(() =>
      serializeCommentDraft('Codex', [{ kind: 'agent', agentId: 'My Agent', start: 0, end: 5 }]),
    ).toThrow('Invalid comment agent ID');
  });

  test('stay literal text when escaped', () => {
    const literal = 'Type <@a:codex-acp> to ask Codex';
    const stored = serializeCommentDraft(literal, []);
    expect(stored).toBe('Type \\<@a:codex-acp> to ask Codex');
    expect(parseCommentTokens(stored)).toEqual([{ kind: 'text', text: literal }]);
  });
});

test('selected people need no visible at sign and file aliases survive edits', () => {
  expect(serializeCommentDraft('Mike', [{ userId, start: 0, end: 4 }])).toBe(
    commentMentionToken(userId),
  );
  const stored = serializeCommentDraft('Plan', [
    { kind: 'file', target: 'docs/plan.md', alias: 'Plan', anchor: 'details', start: 0, end: 4 },
  ]);
  expect(stored).toBe('[Plan](/docs/plan.md#details)');
  expect(parseCommentTokens(stored)).toEqual([
    {
      kind: 'file',
      format: 'markdown',
      text: stored,
      target: 'docs/plan.md',
      alias: 'Plan',
      anchor: 'details',
    },
  ]);
  expect(parseCommentTokens(serializeCommentDraft('Literal [[docs/plan]]', []))).toEqual([
    { kind: 'text', text: 'Literal [[docs/plan]]' },
  ]);
});

test('file aliases that resemble Markdown delimiters serialize and parse losslessly', () => {
  for (const alias of [
    '__init__',
    '_draft_',
    '*literal*',
    '`code`',
    'a\\b',
    '[label]',
    '&amp;',
    '<tag>',
  ]) {
    const body = alias;
    const stored = serializeCommentDraft(body, [
      { kind: 'file', target: 'docs/plan.md', alias, start: 0, end: body.length },
    ]);
    expect(parseCommentTokens(stored)).toEqual([
      {
        kind: 'file',
        format: 'markdown',
        text: stored,
        target: 'docs/plan.md',
        alias,
        anchor: null,
      },
    ]);
  }
  const source = '[\\_draft\\_](/notes/real.md)';
  const parsed = parseCommentTokens(source);
  expect(parsed).toEqual([
    {
      kind: 'file',
      format: 'markdown',
      text: source,
      target: 'notes/real.md',
      alias: '_draft_',
      anchor: null,
    },
  ]);
  expect(
    serializeCommentDraft('_draft_', [
      { kind: 'file', target: 'notes/real.md', alias: '_draft_', start: 0, end: 7 },
    ]),
  ).toBe('[\\_draft\\_](/notes/real.md)');
});

test('Guest parsing redacts valid code mentions but preserves other code syntax', () => {
  for (const body of [
    '`[[ -f x ]] <@types/node> <@usr_7km2xp9qa4ls> <@a:codex-acp>`',
    '```text\n[[ -f x ]] <@types/node> <@usr_7km2xp9qa4ls> <@a:codex-acp>\n```',
  ]) {
    const parts = parseCommentTokens(body, { includeCodeMentions: true });
    expect(parts).not.toBeNull();
    expect(parts?.filter((part) => part.kind === 'mention' || part.kind === 'agent')).toEqual([
      { kind: 'mention', text: '<@usr_7km2xp9qa4ls>', userId },
      { kind: 'agent', text: '<@a:codex-acp>', agentId: 'codex-acp' },
    ]);
    const projected = (parts ?? [])
      .map((part) =>
        part.kind === 'mention' ? 'Member' : part.kind === 'agent' ? 'Agent' : part.text,
      )
      .join('');
    expect(projected).toContain('[[ -f x ]] <@types/node> Member Agent');
    expect(escapeCommentTokenText(projected)).toBe(projected);
  }
});

test('unknown mention syntax stays invalid in prose but literal in code', () => {
  expect(parseCommentTokens('<@types/node>')).toBeNull();
  expect(parseCommentTokens('`<@types/node>`')).toEqual([
    { kind: 'text', text: '`<@types/node>`' },
  ]);
  expect(parseCommentTokens('`<@types/node>`', { includeCodeMentions: true })).toEqual([
    { kind: 'text', text: '`<@types/node>`' },
  ]);
});

test('token escaping leaves code literals intact and escapes tokens in prose', () => {
  expect(escapeCommentTokenText('`[[ -f x ]] <@types/node>`')).toBe('`[[ -f x ]] <@types/node>`');
  expect(escapeCommentTokenText('Literal [[ -f x ]] and <@types/node>')).toBe(
    'Literal \\[[ -f x ]] and \\<@types/node>',
  );
});

test('serialization uses original Markdown code boundaries after replacing a mention', () => {
  const stored = serializeCommentDraft('Bob    [[x]]', [{ userId, start: 0, end: 3 }]);
  expect(stored).toBe(`${commentMentionToken(userId)}    \\[[x]]`);
  expect(parseCommentTokens(stored)).toEqual([
    { kind: 'mention', text: commentMentionToken(userId), userId },
    { kind: 'text', text: '    [[x]]' },
  ]);
});

test.each([
  ['Some Heading', 'Some%20Heading'],
  ['café', 'caf%C3%A9'],
  ['chapter%20one', 'chapter%2520one'],
  ['chapter(1)', 'chapter%281%29'],
])('file anchors serialize safely and round-trip unchanged: %s', (anchor, encoded) => {
  const body = 'Plan';
  const mention = {
    kind: 'file' as const,
    target: 'notes/a.md',
    alias: 'Plan',
    anchor,
    start: 0,
    end: 4,
  };
  const stored = serializeCommentDraft(body, [mention]);
  expect(stored).toBe(`[Plan](/notes/a.md#${encoded})`);
  const parsed = parseCommentTokens(stored);
  expect(parsed).toMatchObject([{ kind: 'file', target: 'notes/a.md', alias: 'Plan', anchor }]);
  if (parsed?.[0]?.kind !== 'file') throw new Error('Expected a parsed file mention');
  expect(serializeCommentDraft(body, [{ ...parsed[0], start: 0, end: body.length }])).toBe(stored);
});

test('a malformed percent escape in a file anchor survives parsing and canonical serialization', () => {
  const parsed = parseCommentTokens('[Plan](/notes/a.md#100%)');
  expect(parsed).toMatchObject([{ kind: 'file', anchor: '100%' }]);
  if (parsed?.[0]?.kind !== 'file') throw new Error('Expected a parsed file mention');
  const stored = serializeCommentDraft('Plan', [{ ...parsed[0], start: 0, end: 4 }]);
  expect(stored).toBe('[Plan](/notes/a.md#100%25)');
  expect(parseCommentTokens(stored)).toMatchObject([{ kind: 'file', anchor: '100%' }]);
});

test('a lone surrogate in a file anchor becomes a well-formed character', () => {
  const stored = commentFileToken('notes/a.md', 'Plan', 'Part\uD800');
  expect(stored).toBe('[Plan](/notes/a.md#Part%EF%BF%BD)');
  expect(parseCommentTokens(stored)).toMatchObject([{ kind: 'file', anchor: 'Part\uFFFD' }]);
});

test('a wiki file token with a spaced anchor can be converted to Markdown safely', () => {
  const source = '[[notes/a#Some Heading]]';
  const parsed = parseCommentTokens(source);
  expect(parsed).toMatchObject([{ kind: 'file', target: 'notes/a', anchor: 'Some Heading' }]);
  const stored = serializeCommentDraft('Plan', [
    { kind: 'file', target: 'notes/a.md', alias: 'Plan', anchor: 'Some Heading', start: 0, end: 4 },
  ]);
  expect(stored).toBe('[Plan](/notes/a.md#Some%20Heading)');
});

test('Guest parsing finds a valid identity token after an invalid code token prefix', () => {
  expect(
    parseCommentTokens('`<@types/node <@usr_7km2xp9qa4ls>`', { includeCodeMentions: true }),
  ).toEqual([
    { kind: 'text', text: '`<@types/node ' },
    { kind: 'mention', text: '<@usr_7km2xp9qa4ls>', userId },
    { kind: 'text', text: '`' },
  ]);
});

function byTarget(renames: ReadonlyMap<string, string>) {
  return (file: CommentFileMention) => renames.get(file.target);
}

test('rename rewrites only wiki links and preserves person tokens, aliases, anchors and code', () => {
  const body = `[[old#heading|Alias]] ${commentMentionToken(userId)} \`[[old]]\`
\\[[old]]
\`\`\`
[[old]]
\`\`\``;
  expect(rewriteCommentFileLinks(body, byTarget(new Map([['old', 'new']])))).toBe(
    body.replace('[[old#heading|Alias]]', '[[new#heading|Alias]]'),
  );
});

test('rename rewrites Markdown file links but leaves literal examples alone', () => {
  const body = `[Plan](/old.md#heading) ${commentMentionToken(userId)} \`[Plan](/old.md)\`
\`\`\`
[Plan](/old.md)
\`\`\``;
  expect(rewriteCommentFileLinks(body, byTarget(new Map([['old.md', 'new.md']])))).toBe(
    body.replace('[Plan](/old.md#heading)', '[Plan](/new.md#heading)'),
  );
});

test('rename preserves Markdown link labels, titles, empty labels, and raw fragments', () => {
  const examples = [
    ['[**bold** label](/old.md)', '[**bold** label](/new.md)'],
    ['[`code`](/old.md)', '[`code`](/new.md)'],
    ['[t](/old.md "Title")', '[t](/new.md "Title")'],
    ['[a *b*](/old.md#sec)', '[a *b*](/new.md#sec)'],
    ['[](/old.md)', '[](/new.md)'],
    ['[t](</old.md#sec%20name> "Title")', '[t](</new.md#sec%20name> "Title")'],
  ];
  for (const [before, after] of examples)
    expect(rewriteCommentFileLinks(before, byTarget(new Map([['old.md', 'new.md']])))).toBe(after);
});

test('rename preserves raw fragment escape spelling after comment anchors are decoded', () => {
  const examples = [
    ['[t](/old.md#sec%20name)', '[t](/new.md#sec%20name)'],
    ['[t](/old.md#sec%2Fname)', '[t](/new.md#sec%2Fname)'],
    ['[t](/old.md#sec%2fname)', '[t](/new.md#sec%2fname)'],
  ];
  for (const [before, after] of examples) {
    expect(rewriteCommentFileLinks(before, byTarget(new Map([['old.md', 'new.md']])))).toBe(after);
    expect(parseCommentTokens(before)).toMatchObject([
      { kind: 'file', anchor: decodeURIComponent(before.split('#')[1]?.split(')')[0] ?? '') },
    ]);
  }
});

test('keeps mention tokens inside Markdown code literal', () => {
  for (const body of [
    '`<@usr_7km2xp9qa4ls>`',
    '`<@a:codex-acp>`',
    '```text\n<@usr_7km2xp9qa4ls> <@a:codex-acp>\n```',
  ]) {
    expect(parseCommentTokens(body)).toEqual([{ kind: 'text', text: body }]);
    expect(serializeCommentDraft(body, [])).toBe(body);
  }
  expect(parseCommentTokens('`literal` <@usr_7km2xp9qa4ls>')).toEqual([
    { kind: 'text', text: '`literal` ' },
    { kind: 'mention', text: '<@usr_7km2xp9qa4ls>', userId },
  ]);
});

describe('a file mention is named by its full path', () => {
  test.each([
    ['[Plan](/docs/plan.md)', 'docs/plan.md'],
    ['[Plan](/docs/plan.mdx)', 'docs/plan.mdx'],
    ['[Plan](/beta.md.md)', 'beta.md.md'],
    ['[Plan](/docs/My%20Plan.MD)', 'docs/My Plan.MD'],
    ['[Plan](/docs/plan)', 'docs/plan'],
  ])('%j parses to the target %j with no separate extension', (body, target) => {
    expect(parseCommentTokens(body)).toEqual([
      { kind: 'file', format: 'markdown', text: body, target, alias: 'Plan', anchor: null },
    ]);
  });

  test.each([
    ['docs/plan.md', '[Plan](/docs/plan.md)'],
    ['docs/plan.mdx', '[Plan](/docs/plan.mdx)'],
    ['beta.md.md', '[Plan](/beta.md.md)'],
    ['docs/My Plan.MD', '[Plan](/docs/My%20Plan.MD)'],
  ])('a picked page %j is written as %j and read back as the same path', (target, stored) => {
    expect(serializeCommentDraft('Plan', [{ kind: 'file', target, start: 0, end: 4 }])).toBe(
      stored,
    );
    expect(parseCommentTokens(stored)).toEqual([
      { kind: 'file', format: 'markdown', text: stored, target, alias: 'Plan', anchor: null },
    ]);
  });

  test('a wiki link is read as link text, marked as a wiki link', () => {
    expect(parseCommentTokens('[[docs/plan|the plan]]')).toEqual([
      {
        kind: 'file',
        format: 'wiki',
        text: '[[docs/plan|the plan]]',
        target: 'docs/plan',
        alias: 'the plan',
        anchor: null,
      },
    ]);
  });

  test('a link with no label is named by its file name without the page extension', () => {
    expect(commentFileToken('docs/plan.mdx')).toBe('[plan](/docs/plan.mdx)');
  });

  test('a rename rewrites a link to the new full path, whatever extension it takes', () => {
    expect(
      rewriteCommentFileLinks(
        'See [Plan](/docs/plan.md#goals) and [[docs/plan|the plan]]',
        byTarget(
          new Map([
            ['docs/plan.md', 'archive/design.mdx'],
            ['docs/plan', 'archive/design'],
          ]),
        ),
      ),
    ).toBe('See [Plan](/archive/design.mdx#goals) and [[archive/design|the plan]]');
  });
});

test('a stored file mention carries its full path and refuses a separate extension', () => {
  const mention = { kind: 'file', target: 'notes/spec.mdx', start: 0, end: 4 };
  expect(CommentMentionSchema.parse(mention)).toEqual(mention);
  expect(CommentMentionSchema.safeParse({ ...mention, extension: '.mdx' }).success).toBe(false);
});
