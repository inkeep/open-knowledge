import { citedPrecedents, PrecedentRegistry } from './precedents.mjs';
import { findRotMatches } from './rot.mjs';

export const SANCTIONED_TAGS = [];

const PRECEDENT_CITATION_FIX =
  'Cite a precedent by its name in PRECEDENTS.md, as `precedent #<name>`, or one of its sub-rules as `precedent #<name>(<sub-rule>)` with a sub-rule its line names; or drop the citation.';

export const DOCS_URL_BASE =
  'https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/no-comments/README.md';

const LINTIGNORE_RE = /(?:^|\n)[^\S\n]*(?:\/\*+|\*+)?[^\S\n]*@lintignore\b/;
const LINTIGNORE_WITH_REASON_RE =
  /(?:^|\n)[^\S\n]*(?:\/\*+|\*+)?[^\S\n]*@lintignore[^\S\n]+(?!\*\/)\S/;

const TAG_LINE_PREFIX = '(?:^|\\n)[^\\S\\n]*(?:\\/\\/+|\\/\\*+|\\*+)?[^\\S\\n]*';
const DEPRECATED_TAG_LINE_RE = new RegExp(`${TAG_LINE_PREFIX}@deprecated\\b`);
const JSDOC_TYPE_LINE_RE =
  /^@(?:type|typedef|param|returns?|template|satisfies|callback|property|prop|this|enum)\b(?:[^{}]*\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})?[ \t]*[\w$[\]().'"@/|<>,=-]*[ \t]*$/;
const JSDOC_IMPORT_LINE_RE = /^@import[ \t]+\{[^}]*\}[ \t]+from[ \t]+['"][^'"]+['"];?$/;

function isJsdocTypeComment(text) {
  if (!text.startsWith('/**')) return false;
  const lines = commentBodyLines(text).filter((line) => line.trim() !== '');
  if (lines.length === 0) return false;
  return lines.every(
    (line) => JSDOC_TYPE_LINE_RE.test(line.trim()) || JSDOC_IMPORT_LINE_RE.test(line.trim()),
  );
}

const TAG_LINE_RE_CACHE = new Map();

function tagOnOwnLine(text, tag) {
  let re = TAG_LINE_RE_CACHE.get(tag);
  if (!re) {
    re = new RegExp(`${TAG_LINE_PREFIX}${tag}(?![\\w-])`);
    TAG_LINE_RE_CACHE.set(tag, re);
  }
  return re.test(text);
}

export const OPENING_LINE_WINDOW = 3;

export const DIRECTIVE_PATTERNS = [
  {
    id: 'biome-ignore',
    target: 'headline',
    regex: /^biome-ignore(?:-all|-start|-end)?\s+\S+\s*:\s*\S/,
  },
  {
    id: 'oxlint-disable',
    target: 'headline',
    regex: /^oxlint-(?:disable|enable)(?:-next-line|-line)?\b/,
  },
  {
    id: 'eslint-disable',
    target: 'headline',
    regex: /^eslint-(?:disable|enable)(?:-next-line|-line)?\b/,
  },
  {
    id: 'vite-ignore',
    target: 'headline',
    regex: /^@vite-ignore\b/,
  },
  {
    id: 'triple-slash-reference',
    target: 'text',
    regex: /^\/\/\/\s*<reference\b/,
  },
  {
    id: 'vitest-environment',
    target: 'headline',
    regex: /^@vitest-environment\s+\S/,
  },
  {
    id: 'ts-nocheck',
    target: 'headline',
    regex: /^@ts-nocheck\b/,
  },
  {
    id: 'ts-check',
    target: 'headline',
    regex: /^@ts-check\b/,
  },
  {
    id: 'license-header',
    target: 'opening-lines',
    regex:
      /^(?:SPDX-License-Identifier:[ \t]*\(*[A-Za-z0-9.-]+(?::[A-Za-z0-9.-]+)?\+?\)*(?:[ \t]+(?:AND|OR|WITH)[ \t]+\(*[A-Za-z0-9.-]+(?::[A-Za-z0-9.-]+)?\+?\)*)*[ \t]*|@license\b.*)$/m,
  },
  {
    id: 'legal-comment',
    target: 'opener',
    regex: /^\/(?:\*|\/)!/,
  },
  {
    id: 'pure-annotation',
    target: 'headline',
    regex: /^[@#]__PURE__/,
  },
  {
    id: 'no-side-effects-annotation',
    target: 'headline',
    regex: /^[@#]__NO_SIDE_EFFECTS__\s*$/,
  },
  {
    id: 'preserve',
    target: 'headline',
    regex: /^@preserve\b/,
  },
  {
    id: 'jsx-pragma',
    target: 'headline',
    regex: /^@jsx(?:Runtime|ImportSource)\s+\S+\s*$/,
  },
  {
    id: 'bundler-ignore',
    target: 'headline',
    regex: /^(?:webpackIgnore|turbopackIgnore|turbopackOptional)\s*:\s*true\s*$/,
  },
  {
    id: 'coverage-ignore',
    target: 'headline',
    regex: /^(?:v8|c8|istanbul) ignore\b/,
  },
  {
    id: 'knip-lintignore',
    target: 'block-headline',
    regex: /^@lintignore[ \t]+(?!\*\/)\S/,
  },
];

const DIRECTIVE_REGISTRIES = {
  'c-family': { typescript: DIRECTIVE_PATTERNS, 'esm-script': DIRECTIVE_PATTERNS },
  'hash-family': { shell: [] },
};

export function directivesFor(extractor, fileClass) {
  const registry = DIRECTIVE_REGISTRIES[extractor]?.[fileClass];
  if (registry === undefined) {
    throw new Error(
      `no directive registry is declared for ${extractor} x ${fileClass}. A file class admits the ` +
        'shapes its own tools parse, so an undeclared one has no answer to give; declare it, ' +
        'empty if this repository runs nothing that reads a directive there.',
    );
  }
  return registry;
}

function openingLines(text) {
  const lines = [];
  for (const line of commentBodyLines(text)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    lines.push(trimmed);
    if (lines.length === OPENING_LINE_WINDOW) break;
  }
  return lines.join('\n');
}

const DIRECTIVE_SUBJECTS = {
  __proto__: null,
  headline: (headline) => headline,
  'block-headline': (headline, text) => (text.startsWith('/*') ? headline : null),
  'opening-lines': (_headline, text) => openingLines(text),
  opener: (_headline, text) => text,
  text: (_headline, text) => text,
};

function directiveSubject(target, headline, text) {
  const subject = DIRECTIVE_SUBJECTS[target];
  if (subject === undefined) {
    throw new Error(
      `no comment subject is declared for the directive target ${JSON.stringify(target)}. A ` +
        'target names the slice of a comment a shape is anchored to, so an undeclared one has no ' +
        'answer to give; declare it in DIRECTIVE_SUBJECTS beside the others rather than falling ' +
        'back to the whole comment, which silently widens every shape that names it.',
    );
  }
  return subject(headline, text);
}

const TS_EXPECT_ERROR_RE = /^@ts-expect-error\s*(.*)$/;
const TS_IGNORE_RE = /@ts-ignore\b/;

export const UPSTREAM_REFERENT_SHAPES = [
  { id: 'github-issue', regex: /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#\d+$/ },
  { id: 'rfc', regex: /^RFC \d+(?: §[\w.§-]+)?$/ },
  { id: 'commonmark', regex: /^CommonMark §[\w.§-]+$/ },
  {
    id: 'package-version',
    regex: /^@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?@\d[\w.+-]*$/i,
  },
];

const TRACKER_URL_RE =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d+)\/?$/;

export function parseUpstreamReferent(referent) {
  return referent.split(',').map((part) => {
    const raw = part.trim();
    const url = TRACKER_URL_RE.exec(raw);
    const resolved = url ? `${url[1]}/${url[2]}#${url[3]}` : raw;
    const shape = UPSTREAM_REFERENT_SHAPES.find((candidate) => candidate.regex.test(resolved));
    return { raw, referent: resolved, shape: shape?.id ?? null };
  });
}

export const GUARD_MARKERS = [
  { id: 'error-log-shape-ok', regex: /\berror-log-shape-ok:\s*\S/ },
  { id: 'defect-class', regex: /\bDefect class:\s*\S/ },
  { id: 'tolerated-call-site', regex: /\bTOLERATED:\s*\S/ },
];

const GUARD_MARKER_TARGET = 'opening-lines';

const UPSTREAM_PREFIX_RE = /^UPSTREAM\(([^)]*)\):/;
const CONTRACT_PREFIX_RE = /^(STOP|WARN):\s*\S/;

const HASH_BODY_LINE_RE = /^\s*#\s?/;

export function commentBodyLines(text) {
  if (text.startsWith('#')) {
    return text.split('\n').map((line) => line.replace(HASH_BODY_LINE_RE, '').trimEnd());
  }
  let body = text;
  if (body.startsWith('/*')) {
    body = body.slice(body.startsWith('/**') ? 3 : 2);
    if (body.endsWith('*/')) body = body.slice(0, -2);
  } else if (body.startsWith('///')) {
    body = body.slice(3);
  } else if (body.startsWith('//')) {
    body = body.slice(2);
  }
  return body.split('\n').map((line) => line.replace(/^\s*\*?\s?/, '').trimEnd());
}

export function classificationText(text) {
  return text.includes('\r') ? text.replaceAll('\r', '') : text;
}

export function commentHeadline(text) {
  for (const line of commentBodyLines(text)) {
    if (line.trim() !== '') return line.trim();
  }
  return '';
}

function violation(className, fix, detail) {
  return {
    allowed: false,
    class: className,
    fix,
    detail,
    docsUrl: `${DOCS_URL_BASE}#${className}`,
  };
}

function allowed(className, detail) {
  return { allowed: true, class: className, detail };
}

function withRotScan(verdict, text) {
  const hits = findRotMatches(text);
  if (hits.length === 0) return verdict;
  const tokens = hits.map((hit) => `"${hit.token}" (${hit.id})`).join(', ');
  return violation(
    'rot-in-survivor',
    hits.map((hit) => hit.fix).join(' '),
    `${verdict.class} comment carries the rot token${hits.length > 1 ? 's' : ''} ${tokens}`,
  );
}

export function isMarkerHead(text) {
  const headline = commentHeadline(classificationText(text));
  return CONTRACT_PREFIX_RE.test(headline) || UPSTREAM_PREFIX_RE.test(headline);
}

export function classifyComment(comment, options = {}) {
  const {
    precedentRegistry,
    jsdocTypes = false,
    sanctionedTags = SANCTIONED_TAGS,
    directives = DIRECTIVE_PATTERNS,
  } = options;
  const text = classificationText(comment.text);
  const headline = commentHeadline(text);

  if (TS_IGNORE_RE.test(text)) {
    return violation(
      'banned-directive',
      'Use `@ts-expect-error <reason>` — it fails when the underlying error disappears.',
      '@ts-ignore is banned; it silently outlives the error it suppresses',
    );
  }

  if (LINTIGNORE_RE.test(text) && !LINTIGNORE_WITH_REASON_RE.test(text)) {
    return violation(
      'unreasoned-directive',
      'Append the reason inline: `@lintignore <why knip cannot see the consumer>`.',
      '@lintignore without a reason',
    );
  }

  const expectError = TS_EXPECT_ERROR_RE.exec(headline);
  if (expectError) {
    const reason = expectError[1].replace(/\*\/\s*$/, '').trim();
    if (reason === '') {
      return violation(
        'unreasoned-directive',
        'Append the reason inline: `@ts-expect-error <why the error is expected>`.',
        '@ts-expect-error without a reason',
      );
    }
    return withRotScan(allowed('directive', '@ts-expect-error'), text);
  }

  for (const directive of directives) {
    const subject = directiveSubject(directive.target, headline, text);
    if (subject !== null && directive.regex.test(subject)) {
      return withRotScan(allowed('directive', directive.id), text);
    }
  }

  for (const tag of sanctionedTags) {
    if (tagOnOwnLine(text, tag)) return withRotScan(allowed('sanctioned-tag', tag), text);
  }

  if (DEPRECATED_TAG_LINE_RE.test(text))
    return withRotScan(allowed('deprecated', '@deprecated'), text);

  if (CONTRACT_PREFIX_RE.test(headline)) {
    return withRotScan(allowed('contract-marker', headline.slice(0, headline.indexOf(':'))), text);
  }

  const upstream = UPSTREAM_PREFIX_RE.exec(headline);
  if (upstream) {
    const parts = parseUpstreamReferent(upstream[1]);
    const unresolved = parts.filter((part) => part.shape === null);
    if (unresolved.length > 0) {
      return violation(
        'invalid-upstream-referent',
        'Every parenthesized referent must be shape-valid; supporting links belong in the marker body. Use a resolvable referent: `owner/repo#N`, a github.com issue or pull URL, `RFC <n>`, `CommonMark §<n>`, or `pkg@<version>`. Separate several with commas.',
        `UPSTREAM referent ${unresolved.map((part) => `"${part.raw}"`).join(', ')} matches no accepted shape`,
      );
    }
    return withRotScan(
      allowed('contract-marker', `UPSTREAM/${parts.map((part) => part.shape).join('+')}`),
      text,
    );
  }

  const guardSubject = directiveSubject(GUARD_MARKER_TARGET, headline, text);
  for (const marker of GUARD_MARKERS) {
    if (marker.regex.test(guardSubject))
      return withRotScan(allowed('guard-marker', marker.id), text);
  }

  const cited = citedPrecedents(text);
  if (cited.length > 0) {
    if (!(precedentRegistry instanceof PrecedentRegistry)) {
      throw new TypeError(
        'classifyComment needs a PrecedentRegistry to judge a precedent citation; load one ' +
          'with loadPrecedentRegistry(repoRoot).',
      );
    }
    const unknown = cited.find(({ name }) => !precedentRegistry.has(name));
    if (unknown !== undefined) {
      return violation(
        'invalid-precedent',
        PRECEDENT_CITATION_FIX,
        unknown.malformed
          ? `precedent #${unknown.cited} is malformed: write \`precedent #<name>\` or ` +
              '`precedent #<name>(<sub-rule>, ...)`, with the sub-rule list closed on the same ' +
              'line and nothing but a space or punctuation other than `-`, `_` or `(` right after it'
          : `precedent #${unknown.cited} names no precedent in PRECEDENTS.md`,
      );
    }
    for (const { name, subRules } of cited) {
      const missing = subRules.find((subRule) => !precedentRegistry.hasSubRule(name, subRule));
      if (missing === undefined) continue;
      const listed = precedentRegistry.subRulesOf(name);
      return violation(
        'invalid-precedent',
        PRECEDENT_CITATION_FIX,
        `precedent #${name} has no sub-rule \`${missing}\`` +
          (listed.length > 0
            ? `; its sub-rules are ${listed.map((sub) => `\`${sub}\``).join(', ')}`
            : '; it has no sub-rules'),
      );
    }
    return withRotScan(allowed('precedent-citation', `precedent #${cited[0].cited}`), text);
  }

  if (jsdocTypes && isJsdocTypeComment(text)) {
    return withRotScan(allowed('jsdoc-type', 'type annotation'), text);
  }

  return violation(
    'prose',
    'Delete it. Put the reasoning in the commit message, the PR body, AGENTS.md, or the spec.',
    'comment matches no allowlist class',
  );
}
