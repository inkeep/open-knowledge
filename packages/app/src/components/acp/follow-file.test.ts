import { describe, expect, test } from 'vitest';
import type { RenderedToolCall } from '@/lib/acp/thread-event-model';
import type { Brain } from '@/lib/brain-paths';
import {
  decideFollowNavigation,
  documentPathFromAbsolutePath,
  type FollowNavState,
  followTargetFromToolCall,
  INITIAL_FOLLOW_NAV_STATE,
  latestFollowTarget,
} from './follow-file';

const ok = (tool: string) => ({
  name: `mcp__open-knowledge__${tool}`,
  server: 'open-knowledge',
  tool,
});

const posix: Brain = { contentDir: '/home/me/notes', pathSeparator: '/' };
const windows: Brain = { contentDir: 'C:\\Users\\me\\notes', pathSeparator: '\\' };

function call(overrides: Partial<RenderedToolCall>): RenderedToolCall {
  return {
    kind: 'tool_call',
    toolCallId: 'c1',
    title: 'Tool',
    toolKind: 'edit',
    status: 'in_progress',
    diffs: [],
    terminalIds: [],
    content: [],
    locations: [],
    rawInput: undefined,
    identity: null,
    ...overrides,
  };
}

describe('documentPathFromAbsolutePath', () => {
  test('maps markdown files inside the workspace to their document paths', () => {
    expect(documentPathFromAbsolutePath('/home/me/notes/plans/launch.md', posix)).toBe(
      'plans/launch.md',
    );
    expect(documentPathFromAbsolutePath('/home/me/notes/intro.mdx', posix)).toBe('intro.mdx');
    expect(documentPathFromAbsolutePath('/home/me/notes/README.MD', posix)).toBe('README.MD');
  });

  test('rejects paths outside the workspace and non-markdown files', () => {
    expect(documentPathFromAbsolutePath('/etc/passwd', posix)).toBeNull();
    expect(documentPathFromAbsolutePath('/home/me/notes-other/x.md', posix)).toBeNull();
    expect(documentPathFromAbsolutePath('/home/me/notes/image.png', posix)).toBeNull();
  });

  test('handles Windows separators', () => {
    expect(documentPathFromAbsolutePath('C:\\Users\\me\\notes\\a\\b.md', windows)).toBe('a/b.md');
  });
});

describe('followTargetFromToolCall', () => {
  test('OK MCP write (real Codex rawInput shape: arguments.document.path) resolves', () => {
    const target = followTargetFromToolCall(
      call({
        identity: ok('write'),
        toolKind: 'execute',
        rawInput: {
          server: 'open-knowledge',
          tool: 'write',
          arguments: {
            cwd: '/somewhere',
            document: { path: 'orbit/plan.md', frontmatter: { title: 'Plan' } },
          },
        },
      }),
      posix,
    );
    expect(target).toBe('orbit/plan.md');
  });

  test('an .mdx MCP doc path is followed by that exact path', () => {
    const target = followTargetFromToolCall(
      call({
        identity: ok('edit'),
        rawInput: {
          server: 'open-knowledge',
          tool: 'edit',
          arguments: { document: { path: 'orbit/plan.mdx', find: 'a', replace: 'b' } },
        },
      }),
      posix,
    );
    expect(target).toBe('orbit/plan.mdx');
  });

  test('batch write (documents[]) follows the LAST entry — the most recent write', () => {
    const target = followTargetFromToolCall(
      call({
        identity: ok('write'),
        toolKind: 'execute',
        rawInput: {
          server: 'open-knowledge',
          tool: 'write',
          arguments: {
            cwd: '/somewhere',
            documents: [
              { path: 'articles/coffee/espresso.md', frontmatter: { title: 'Espresso' } },
              { path: 'articles/coffee/latte.md', frontmatter: { title: 'Latte' } },
              { path: 'articles/coffee/french-press.md', frontmatter: { title: 'French Press' } },
            ],
          },
        },
      }),
      posix,
    );
    expect(target).toBe('articles/coffee/french-press.md');
  });

  test('batch write skips non-object trailing entries; an empty batch is no target', () => {
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('write'),
          rawInput: {
            server: 'open-knowledge',
            tool: 'write',
            arguments: {
              documents: [{ path: 'articles/coffee/beans.md' }, 'junk'],
            },
          },
        }),
        posix,
      ),
    ).toBe('articles/coffee/beans.md');
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('write'),
          rawInput: {
            server: 'open-knowledge',
            tool: 'write',
            arguments: { documents: [] },
          },
        }),
        posix,
      ),
    ).toBeNull();
  });

  test('folder-creation write (folder.path, no documents) is not a doc target', () => {
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('write'),
          rawInput: {
            server: 'open-knowledge',
            tool: 'write',
            arguments: {
              cwd: '/somewhere',
              folder: { path: 'articles/coffee', frontmatter: { title: 'Coffee Wiki' } },
            },
          },
        }),
        posix,
      ),
    ).toBeNull();
  });

  test.each(['read', 'search', 'execute', 'other'] as const)(
    'flat docName on a %s-shaped tool call never follows',
    (kind) => {
      expect(
        followTargetFromToolCall(
          call({
            identity: ok('history'),
            toolKind: kind,
            rawInput: {
              server: 'open-knowledge',
              tool: 'history',
              arguments: { docName: 'notes/today.md' },
            },
          }),
          posix,
        ),
      ).toBeNull();
      expect(
        followTargetFromToolCall(
          call({ toolKind: kind, rawInput: { docName: 'notes/today.md' } }),
          posix,
        ),
      ).toBeNull();
    },
  );

  test('flat docName argument shape also resolves', () => {
    const target = followTargetFromToolCall(
      call({
        identity: ok('write'),
        toolKind: 'other',
        rawInput: {
          server: 'open-knowledge',
          tool: 'write',
          arguments: { docName: 'demo/plan.md', content: '# hi' },
        },
      }),
      posix,
    );
    expect(target).toBe('demo/plan.md');
  });

  test('arguments-direct rawInput shape also resolves', () => {
    expect(
      followTargetFromToolCall(
        call({ identity: ok('write'), rawInput: { docName: 'notes/today.md' } }),
        null,
      ),
    ).toBe('notes/today.md');
  });

  test('move follows the destination', () => {
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('move'),
          rawInput: { tool: 'move', arguments: { from: 'a.md', to: 'b.md' } },
        }),
        posix,
      ),
    ).toBe('b.md');
  });

  test('deletions never navigate', () => {
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('delete'),
          rawInput: { tool: 'delete', arguments: { docName: 'gone.md' } },
        }),
        posix,
      ),
    ).toBeNull();
    expect(
      followTargetFromToolCall(
        call({ toolKind: 'delete', locations: [{ path: '/home/me/notes/x.md' }] }),
        posix,
      ),
    ).toBeNull();
  });

  test('falls back to the newest resolvable location', () => {
    const target = followTargetFromToolCall(
      call({
        locations: [
          { path: '/home/me/notes/first.md' },
          { path: '/elsewhere/skip.md' },
          { path: '/home/me/notes/deep/second.md', line: 4 },
        ],
      }),
      posix,
    );
    expect(target).toBe('deep/second.md');
  });

  test('sanitizes hostile documentPaths', () => {
    expect(
      followTargetFromToolCall(
        call({ identity: ok('write'), rawInput: { docName: '../escape.md' } }),
        posix,
      ),
    ).toBeNull();
    expect(
      followTargetFromToolCall(
        call({ identity: ok('write'), rawInput: { docName: '/abs.md' } }),
        posix,
      ),
    ).toBeNull();
    expect(
      followTargetFromToolCall(call({ identity: ok('write'), rawInput: { docName: '' } }), posix),
    ).toBeNull();
  });

  test('skips dot-segment plumbing docs (agent skills, .openknowledge config)', () => {
    expect(
      followTargetFromToolCall(
        call({
          toolKind: 'read',
          locations: [{ path: '/home/me/notes/.codex/skills/open-knowledge/SKILL.md' }],
        }),
        posix,
      ),
    ).toBeNull();
    expect(
      followTargetFromToolCall(
        call({ identity: ok('write'), rawInput: { docName: '.openknowledge/config.md' } }),
        posix,
      ),
    ).toBeNull();
  });

  test('JSON-string arguments (adapter-serialized) resolve like object arguments', () => {
    const target = followTargetFromToolCall(
      call({
        identity: ok('write'),
        rawInput: {
          tool: 'write',
          arguments: JSON.stringify({ document: { path: 'wiki/tea.md', content: '# Tea' } }),
        },
      }),
      posix,
    );
    expect(target).toBe('wiki/tea.md');
  });

  test('tool name at `name` (adapter-dependent) still gates deletions', () => {
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('delete'),
          rawInput: { name: 'delete', arguments: { document: { path: 'wiki/tea.md' } } },
        }),
        posix,
      ),
    ).toBeNull();
  });

  test('the call title never decides whether it follows', () => {
    const rawInput = { document: { path: 'wiki/tea.md' } };
    expect(
      followTargetFromToolCall(
        call({ title: 'open-knowledge - delete', identity: ok('write'), rawInput }),
        posix,
      ),
    ).toBe('wiki/tea.md');
    expect(
      followTargetFromToolCall(call({ title: 'write', identity: ok('delete'), rawInput }), posix),
    ).toBeNull();
  });

  test('arguments shaped like an OK write do not follow without an OK identity', () => {
    const rawInput = {
      server: 'open-knowledge',
      tool: 'write',
      arguments: { docName: 'wiki/tea.md' },
    };
    for (const identity of [
      null,
      { name: 'mcp__github__write', server: 'github', tool: 'write' },
    ]) {
      expect(
        followTargetFromToolCall(call({ toolKind: 'edit', identity, rawInput }), posix),
      ).toBeNull();
    }
  });

  test('skill move (nested from/to) is not a document target', () => {
    expect(
      followTargetFromToolCall(
        call({
          identity: ok('move'),
          rawInput: { tool: 'move', arguments: { skill: { from: 'log/a', to: 'log/b' } } },
        }),
        posix,
      ),
    ).toBeNull();
  });
});

describe('followTargetFromToolCall — exec commands never follow', () => {
  test.each([
    [
      'cat with a relative markdown path',
      { tool: 'exec', arguments: { command: 'cat specs/foo/SPEC.md' } },
    ],
    [
      'quoted paths with spaces',
      { tool: 'exec', arguments: { command: 'cat "my notes/plan.md"' } },
    ],
    ['leading ./ normalization', { tool: 'exec', arguments: { command: 'head -25 ./readme.md' } }],
    [
      'flags-then-md operand',
      { tool: 'exec', arguments: { command: 'grep -rn oauth articles/auth.md' } },
    ],
    ['globs', { tool: 'exec', arguments: { command: 'head -25 specs/*/SPEC.md' } }],
    ['directory listing', { tool: 'exec', arguments: { command: 'ls specs/' } }],
    ['destructive head', { tool: 'exec', arguments: { command: 'rm wiki/tea.md' } }],
    [
      'absolute in-workspace path',
      { tool: 'exec', arguments: { command: 'cat /home/me/notes/wiki/tea.md' } },
    ],
    [
      'absolute out-of-workspace path',
      { tool: 'exec', arguments: { command: 'cat /etc/motd.md' } },
    ],
    ['piped md operand', { tool: 'exec', arguments: { command: 'cat notes.md | head -5' } }],
    ['bare command field (native terminal)', { command: 'cat wiki/tea.md' }],
  ])('%s never follows', (_label, rawInput) => {
    const identity = 'tool' in rawInput ? ok('exec') : null;
    expect(
      followTargetFromToolCall(call({ toolKind: 'execute', identity, rawInput }), posix),
    ).toBeNull();
  });

  test('latestFollowTarget picks up the most recent write while ignoring intervening reads', () => {
    const items = [
      {
        kind: 'tool_call',
        toolKind: 'edit',
        title: 'write',
        locations: [],
        identity: ok('write'),
        rawInput: { tool: 'write', arguments: { documents: [{ path: 'articles/caffeine.md' }] } },
      },
      {
        kind: 'tool_call',
        toolKind: 'execute',
        title: 'exec',
        locations: [],
        identity: ok('exec'),
        rawInput: { tool: 'exec', arguments: { command: 'cat log.md' } },
      },
    ];
    expect(latestFollowTarget(items, posix)).toBe('articles/caffeine.md');
  });
});

describe('followTargetFromToolCall — location-based follow is write-only', () => {
  test.each(['execute', 'search', 'other', 'read'] as const)(
    '%s never navigates from its locations (even when the doc exists)',
    (kind) => {
      expect(
        followTargetFromToolCall(
          call({ toolKind: kind, locations: [{ path: '/home/me/notes/main.md' }] }),
          posix,
        ),
      ).toBeNull();
    },
  );

  test('a move call names the destination — its location follows even when the doc does not exist yet', () => {
    expect(
      followTargetFromToolCall(
        call({
          toolKind: 'move',
          locations: [{ path: '/home/me/notes/renamed/destination.md' }],
        }),
        posix,
      ),
    ).toBe('renamed/destination.md');
  });

  test('an edit call may name a doc that does not exist YET — its location still follows', () => {
    expect(
      followTargetFromToolCall(
        call({ toolKind: 'edit', locations: [{ path: '/home/me/notes/brand/new-page.md' }] }),
        posix,
      ),
    ).toBe('brand/new-page.md');
  });

  test('latestFollowTarget ignores a read location and lands on the last write', () => {
    const items = [
      {
        kind: 'tool_call',
        toolKind: 'edit',
        title: 'write',
        locations: [{ path: '/home/me/notes/articles/caffeine.md' }],
        rawInput: undefined,
      },
      {
        kind: 'tool_call',
        toolKind: 'read',
        title: 'read',
        locations: [{ path: '/home/me/notes/main.md' }],
        rawInput: undefined,
      },
    ];
    expect(latestFollowTarget(items, posix)).toBe('articles/caffeine.md');
  });
});

describe('latestFollowTarget', () => {
  test('the last tool call with a resolvable target wins', () => {
    const items = [
      { kind: 'message' },
      call({ identity: ok('write'), rawInput: { docName: 'one.md' } }),
      call({ identity: ok('exec'), rawInput: { tool: 'exec', arguments: { command: 'ls' } } }),
      call({ identity: ok('write'), rawInput: { docName: 'two.md' } }),
      { kind: 'notice' },
    ];
    expect(latestFollowTarget(items, posix)).toBe('two.md');
  });

  test('null when nothing followable happened', () => {
    expect(latestFollowTarget([{ kind: 'message' }], posix)).toBeNull();
  });

  test("a write from an earlier turn is not the current turn's target", () => {
    const items = [
      { kind: 'message', role: 'user' },
      call({ identity: ok('write'), rawInput: { docName: 'one.md' } }),
      { kind: 'message', role: 'agent' },
      { kind: 'message', role: 'user' },
      call({ identity: ok('exec'), rawInput: { tool: 'exec', arguments: { command: 'ls' } } }),
    ];
    expect(latestFollowTarget(items, posix)).toBeNull();
  });
});

describe('decideFollowNavigation', () => {
  const initial: FollowNavState = INITIAL_FOLLOW_NAV_STATE;

  test('no target → stay put, state unchanged', () => {
    expect(decideFollowNavigation(null, 'reading/here', initial)).toEqual({
      navigateTo: null,
      state: initial,
    });
  });

  test('first follow of a turn navigates and records the target', () => {
    expect(decideFollowNavigation('sprint-notes', 'demo-outline', initial)).toEqual({
      navigateTo: 'sprint-notes',
      state: { lastFollowed: 'sprint-notes', yielded: false, reArmed: false },
    });
  });

  test('same target again → no re-navigation', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: false, reArmed: false };
    expect(decideFollowNavigation('sprint-notes', 'sprint-notes', state)).toEqual({
      navigateTo: null,
      state,
    });
  });

  test('agent moves to a new file while the reader stayed on track → follows along', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: false, reArmed: false };
    expect(decideFollowNavigation('orbit/plan', 'sprint-notes', state)).toEqual({
      navigateTo: 'orbit/plan',
      state: { lastFollowed: 'orbit/plan', yielded: false, reArmed: false },
    });
  });

  test('reader navigated off-track → yields, and stays yielded for later targets', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: false, reArmed: false };
    const first = decideFollowNavigation('orbit/plan', 'demo-outline', state);
    expect(first).toEqual({
      navigateTo: null,
      state: { lastFollowed: 'sprint-notes', yielded: true, reArmed: false },
    });
    const second = decideFollowNavigation('orbit/deep', 'demo-outline', first.state);
    expect(second).toEqual({
      navigateTo: null,
      state: { lastFollowed: 'sprint-notes', yielded: true, reArmed: false },
    });
  });

  test('the user navigating to the exact new target is not treated as off-track', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: false, reArmed: false };
    const decision = decideFollowNavigation('orbit/plan', 'orbit/plan', state);
    expect(decision).toEqual({
      navigateTo: null,
      state: { lastFollowed: 'orbit/plan', yielded: false, reArmed: false },
    });
    expect(decideFollowNavigation('orbit/next', 'orbit/plan', decision.state).navigateTo).toBe(
      'orbit/next',
    );
  });

  test('an unknown current doc (null hash) on first follow still navigates', () => {
    expect(decideFollowNavigation('sprint-notes', null, initial)).toEqual({
      navigateTo: 'sprint-notes',
      state: { lastFollowed: 'sprint-notes', yielded: false, reArmed: false },
    });
  });

  test('a null current hash after a prior follow still follows the next target', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: false, reArmed: false };
    const decision = decideFollowNavigation('orbit/plan', null, state);
    expect(decision).toEqual({
      navigateTo: 'orbit/plan',
      state: { lastFollowed: 'orbit/plan', yielded: false, reArmed: false },
    });
  });

  test('a null current hash while yielded stays yielded (unknown hash does not un-latch)', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: true, reArmed: false };
    expect(decideFollowNavigation('orbit/plan', null, state)).toEqual({
      navigateTo: null,
      state,
    });
  });

  test('user opening the agent target while yielded does not clear the yield latch', () => {
    const state: FollowNavState = { lastFollowed: 'sprint-notes', yielded: true, reArmed: false };
    expect(decideFollowNavigation('orbit/plan', 'orbit/plan', state)).toEqual({
      navigateTo: null,
      state,
    });
  });

  test('re-armed state (fresh cold turn) follows a new target from a parked reader', () => {
    expect(decideFollowNavigation('orbit/plan', 'demo-outline', initial)).toEqual({
      navigateTo: 'orbit/plan',
      state: { lastFollowed: 'orbit/plan', yielded: false, reArmed: false },
    });
  });

  test('turn boundary re-arm dedupes the stale followTarget (no yank to yesterday`s work)', () => {
    const yielded: FollowNavState = { lastFollowed: 'sprint-notes', yielded: true, reArmed: false };
    const rearmed: FollowNavState = { ...yielded, yielded: false, reArmed: true };
    const staleTick = decideFollowNavigation('sprint-notes', 'demo-outline', rearmed);
    expect(staleTick).toEqual({ navigateTo: null, state: rearmed });
    const fresh = decideFollowNavigation('orbit/plan', 'demo-outline', staleTick.state);
    expect(fresh).toEqual({
      navigateTo: 'orbit/plan',
      state: { lastFollowed: 'orbit/plan', yielded: false, reArmed: false },
    });
    const later = decideFollowNavigation('orbit/deep', 'demo-outline', fresh.state);
    expect(later).toEqual({
      navigateTo: null,
      state: { lastFollowed: 'orbit/plan', yielded: true, reArmed: false },
    });
  });
});
