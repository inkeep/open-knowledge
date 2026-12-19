#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { realPublishedReleaseTags } from './published-release-tags.mjs';
import { realFindMirroredCommits, resolveShippedVersion } from './resolve-shipped-version.mjs';
import { createTagContainment } from './tag-containment.mjs';

const BETA_VERSION_RE = /-beta\.\d+$/;
const PRIVATE_PR_RE = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;
const PRIVATE_REPO = 'inkeep/agents-private';
const PR_BATCH_SIZE = 4;
const runFile = promisify(execFile);
const MAX_PAGES = 1000;
export const KEY_REJECTED_OUTPUT = 'linear_key_rejected';

function log(...args) {
  process.stderr.write(`${args.join(' ')}\n`);
}

export function isBetaRelease(release) {
  return BETA_VERSION_RE.test(String(release?.version ?? ''));
}

export function planTicketReconciliation({
  attachedReleases,
  publishedStableTags,
  shippedTag,
  evidence,
  releaseByVersion,
}) {
  if (evidence === 'unresolvable') {
    return { action: 'skip', add: [], remove: [], reason: 'unresolvable-fix-commit' };
  }

  const stables = (attachedReleases ?? []).filter((r) => publishedStableTags.has(`v${r.version}`));

  if (!shippedTag) {
    return stables.length === 0
      ? { action: 'noop', add: [], remove: [], reason: 'not-in-any-stable' }
      : {
          action: 'reattach',
          add: [],
          remove: stables.map((r) => r.id),
          reason: 'not-in-any-stable',
        };
  }

  const wantVersion = shippedTag.replace(/^v/, '');
  const want = releaseByVersion.get(wantVersion);
  if (!want) {
    return { action: 'skip', add: [], remove: [], reason: `no-release-object:${wantVersion}` };
  }

  const already = stables.some((r) => r.id === want.id);
  const wrong = stables.filter((r) => r.id !== want.id);
  if (already && wrong.length === 0) {
    return { action: 'noop', add: [], remove: [], reason: 'already-correct' };
  }
  return {
    action: already ? 'reattach' : 'attach',
    add: already ? [] : [want.id],
    remove: wrong.map((r) => r.id),
    reason: `earliest-containing:${wantVersion}`,
  };
}

export function summarize(plans) {
  const counts = { noop: 0, attach: 0, reattach: 0, skip: 0 };
  for (const p of plans) counts[p.plan.action] = (counts[p.plan.action] ?? 0) + 1;
  return counts;
}

export class LinearKeyRejectedError extends Error {
  constructor(body) {
    super(
      `Linear rejected LINEAR_API_KEY with HTTP 401, so the key has expired or been revoked; rotate the LINEAR_API_KEY secret: ${body.slice(0, 300)}`,
    );
    this.name = 'LinearKeyRejectedError';
  }
}

export function recordFailureOutputs(err, outputPath) {
  if (err instanceof LinearKeyRejectedError && outputPath) {
    appendFileSync(outputPath, `${KEY_REJECTED_OUTPUT}=true\n`);
  }
}

const REQUEST_MS = 20_000;
const MAX_WAIT_MS = 120_000;

class TransientError extends Error {
  constructor(message, minimumMs = 0) {
    super(message);
    this.minimumMs = minimumMs;
  }
}

function transientStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

function retryAfterMs(value) {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function linearCooldown(headers) {
  let wait = retryAfterMs(headers?.get('retry-after'));
  for (const quota of ['requests', 'endpoint-requests', 'complexity', 'endpoint-complexity']) {
    if (headers?.get(`x-ratelimit-${quota}-remaining`) === '0') {
      const reset = Number(headers.get(`x-ratelimit-${quota}-reset`));
      if (Number.isFinite(reset)) wait = Math.max(wait, reset - Date.now());
    }
  }
  return wait;
}

async function withRetry(
  request,
  { sleep = delay, random = Math.random, deadline = Infinity },
  attempts = 4,
) {
  if (Date.now() + REQUEST_MS > deadline)
    throw new Error('Not enough job time left for a stamping request');
  for (let attempt = 1; ; attempt++) {
    try {
      return await request(attempt);
    } catch (err) {
      if (!(err instanceof TransientError)) throw err;
      if (attempt === attempts)
        throw new Error(`${err.message} (after ${attempt} attempts)`, { cause: err });
      const backoff = Math.round(500 * 2 ** (attempt - 1) * (1 + random() / 2));
      const wait = Math.max(backoff, err.minimumMs);
      if (wait > MAX_WAIT_MS || Date.now() + wait + REQUEST_MS > deadline) {
        throw new Error(
          `${err.message}; retry in ${Math.ceil(wait / 1000)}s exceeds stamping budget`,
          { cause: err },
        );
      }
      await sleep(wait);
      if (Date.now() + REQUEST_MS > deadline)
        throw new Error(`${err.message}; not enough job time left to retry`, { cause: err });
    }
  }
}

export async function linear(
  query,
  variables,
  { apiKey = process.env.LINEAR_API_KEY, fetchImpl = fetch, ...timing } = {},
) {
  const body = JSON.stringify({ query, variables });
  return withRetry(
    async () => {
      let res;
      let text;
      try {
        res = await fetchImpl('https://api.linear.app/graphql', {
          method: 'POST',
          headers: { authorization: apiKey, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(REQUEST_MS),
        });
        text = await res.text();
      } catch (err) {
        if (!res || res.ok) {
          const code = err.cause?.code ?? err.code;
          const message = `linear request failed: ${err.message}${code ? ` (${code})` : ''}`;
          if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(code))
            throw new Error(message, { cause: err });
          throw new TransientError(message);
        }
        text = `unreadable response: ${err.message}`;
      }
      if (res.status === 401) throw new LinearKeyRejectedError(text);
      if (!res.ok) {
        const message = `linear HTTP ${res.status}: ${text.slice(0, 300)}`;
        if (transientStatus(res.status))
          throw new TransientError(message, linearCooldown(res.headers));
        throw new Error(message);
      }
      const result = JSON.parse(text);
      if (result.errors?.length)
        throw new Error(`linear graphql: ${JSON.stringify(result.errors).slice(0, 400)}`);
      return result.data;
    },
    timing,
    query.trimStart().startsWith('query') ? 4 : 1,
  );
}

async function stdoutOf(command, args, options) {
  return (await runFile(command, args, options)).stdout;
}

export async function prMergeSha({ owner, repo, number }, { exec = stdoutOf, ...timing } = {}) {
  const env = { ...process.env };
  if (process.env.CROSS_REPO_TOKEN) env.GH_TOKEN = process.env.CROSS_REPO_TOKEN;
  const path = `repos/${owner}/${repo}/pulls/${number}`;
  return withRetry(async (attempt) => {
    let out;
    try {
      out = await exec('gh', ['api', path, '--include', '--jq', '.merged_at,.merge_commit_sha'], {
        encoding: 'utf8',
        env,
        timeout: REQUEST_MS,
        killSignal: 'SIGKILL',
      });
    } catch (err) {
      const timedOut =
        err.killed && err.signal === 'SIGKILL' && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const detail = timedOut
        ? `timed out after ${REQUEST_MS}ms`
        : String(err.stderr || '').trim() || err.message;
      const [headers] = String(err.stdout ?? '').split(/\r?\n\r?\n/);
      const status = Number(
        /^HTTP\/\S+ (\d{3})\b/i.exec(headers)?.[1] ?? /HTTP (\d{3})\b/i.exec(detail)?.[1],
      );
      if (status === 404) return null;
      const message = `gh api ${path} failed${status ? ` (HTTP ${status})` : ''}: ${detail.slice(0, 200)}`;
      const retryAfter = retryAfterMs(/^retry-after: *(.+)$/im.exec(headers)?.[1]);
      const exhausted = /^x-ratelimit-remaining: *0\s*$/im.test(headers);
      if (
        status === 429 ||
        (status === 403 && (exhausted || retryAfter || /secondary rate limit/i.test(detail)))
      ) {
        const reset = Number(/^x-ratelimit-reset: *(\d+)/im.exec(headers)?.[1]);
        const untilReset = exhausted && reset ? reset * 1000 - Date.now() : 0;
        const wait = Math.max(retryAfter, untilReset);
        throw new TransientError(message, wait || 60_000 * 2 ** (attempt - 1));
      }
      if (
        status >= 400
          ? transientStatus(status)
          : /ETIMEDOUT|ECONNRESET|connection (reset|refused)|timed? out|timeout|unexpected EOF|stream error: stream ID \d+; (INTERNAL_ERROR|CANCEL); received from peer|temporary failure|no such host/i.test(
              `${err.code} ${detail}`,
            )
      ) {
        throw new TransientError(message, retryAfter);
      }
      throw new Error(message);
    }
    const [, body] = out.split(/\r?\n\r?\n/);
    const [mergedAt, sha] = body.split('\n').map((s) => s.trim());
    if (!mergedAt || mergedAt === 'null') return null;
    return /^[0-9a-f]{40}$/i.test(sha || '') ? sha.toLowerCase() : null;
  }, timing);
}

const ISSUE_FIELDS = 'pageInfo{ hasNextPage endCursor } nodes{ id identifier }';
const ATTACHMENT_FIELDS = 'pageInfo{ hasNextPage endCursor } nodes{ url }';

const RELEASES_QUERY = `query($releaseId:String!, $after:String){
  release(id:$releaseId){ pipeline{
    releases(first:25, after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{ id name version issues(first:50){ ${ISSUE_FIELDS} } } } } } }`;

const RELEASE_ISSUES_QUERY = `query($id:String!, $after:String!){
  release(id:$id){ issues(first:50, after:$after){ ${ISSUE_FIELDS} } } }`;

const ATTACHMENTS_QUERY = `query($ids:[ID!], $after:String){
  issues(filter:{ id:{ in:$ids } }, first:25, after:$after){
    pageInfo{ hasNextPage endCursor }
    nodes{ id attachments(first:50){ ${ATTACHMENT_FIELDS} } } } }`;

const ISSUE_ATTACHMENTS_QUERY = `query($id:String!, $after:String!){
  issue(id:$id){ attachments(first:50, after:$after){ ${ATTACHMENT_FIELDS} } } }`;

async function collectPages(label, page, next) {
  const nodes = [];
  const seen = new Set();
  for (;;) {
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error(`Incomplete Linear page for ${label}`);
    }
    nodes.push(...page.nodes);
    const { hasNextPage, endCursor } = page.pageInfo;
    if (!hasNextPage) return nodes;
    if (
      typeof endCursor !== 'string' ||
      !endCursor ||
      seen.has(endCursor) ||
      seen.size + 1 >= MAX_PAGES
    ) {
      throw new Error(`Invalid, repeated or excessive pagination cursor for ${label}`);
    }
    seen.add(endCursor);
    page = await next(endCursor);
  }
}

async function fetchAttachments(issueIds, request) {
  const byIssue = new Map();
  for (let i = 0; i < issueIds.length; i += 25) {
    const ids = issueIds.slice(i, i + 25);
    const batch = async (after) => (await request(ATTACHMENTS_QUERY, { ids, after })).issues;
    const issues = await collectPages('attachment batch', await batch(null), batch);
    for (const { id, attachments } of issues) {
      const links = await collectPages(
        `issue ${id}`,
        attachments,
        async (after) => (await request(ISSUE_ATTACHMENTS_QUERY, { id, after })).issue.attachments,
      );
      if (links.some((link) => typeof link?.url !== 'string' || !link.url)) {
        throw new Error(`Incomplete attachment for issue ${id}`);
      }
      byIssue.set(id, [...new Set(links.map((a) => a.url))]);
    }
    for (const id of ids) {
      if (!byIssue.has(id)) throw new Error(`Missing attachments for issue ${id}`);
    }
  }
  return byIssue;
}

export async function fetchPipeline(request, releaseId) {
  if (!releaseId) throw new Error('Missing Linear release ID from sync');
  const list = async (after) =>
    (await request(RELEASES_QUERY, { releaseId, after })).release.pipeline.releases;
  const releases = await collectPages('releases', await list(null), list);
  const tickets = new Map();
  for (const r of releases) {
    if (!r.id) throw new Error('Incomplete release');
    const issues = await collectPages(
      `release ${r.name}`,
      r.issues,
      async (after) => (await request(RELEASE_ISSUES_QUERY, { id: r.id, after })).release.issues,
    );
    const unique = new Map(issues.map((issue) => [issue.id, issue]));
    for (const [id, { identifier }] of unique) {
      if (!id || !identifier) throw new Error(`Incomplete issue for release ${r.name}`);
      const ticket = tickets.get(id) ?? { id, identifier, attachedReleases: [] };
      ticket.attachedReleases.push(r);
      tickets.set(id, ticket);
    }
  }
  const attachments = await fetchAttachments([...tickets.keys()], request);
  for (const ticket of tickets.values()) {
    ticket.prs = attachments.get(ticket.id).filter((url) => PRIVATE_PR_RE.test(url));
  }
  const releaseByVersion = new Map(releases.map((r) => [String(r.version), r]));
  return { releaseByVersion, tickets: [...tickets.values()] };
}

function privatePrNumbers(ticket) {
  return ticket.prs.flatMap((url) => {
    const m = PRIVATE_PR_RE.exec(url);
    return m && `${m[1]}/${m[2]}` === PRIVATE_REPO ? [Number(m[3])] : [];
  });
}

async function lookupMergeShas(numbers, mergeSha) {
  const [owner, repo] = PRIVATE_REPO.split('/');
  const byNumber = new Map();
  const unique = [...new Set(numbers)];
  for (let i = 0; i < unique.length; i += PR_BATCH_SIZE) {
    const batch = unique.slice(i, i + PR_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((number) => mergeSha({ owner, repo, number })),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      byNumber.set(batch[index], result.value);
    }
  }
  return byNumber;
}

function resolveTicket(numbers, rank, versionForPr) {
  let best = null;
  let provenNotShipped = false;
  for (const number of numbers) {
    const r = versionForPr(number);
    if (!r) continue;
    if (r.shipped) {
      if (best === null || rank.get(r.tag) < rank.get(best)) best = r.tag;
    } else if (r.reason === 'not-in-any-stable') {
      provenNotShipped = true;
    }
  }
  if (best) return { evidence: 'shipped', shippedTag: best };
  if (provenNotShipped) return { evidence: 'proven-not-shipped', shippedTag: null };
  return { evidence: 'unresolvable', shippedTag: null };
}

export async function reconcile({
  releaseId,
  live = false,
  report = log,
  request = linear,
  publishedTags = realPublishedReleaseTags,
  mergeSha = prMergeSha,
  findMirroredCommits = realFindMirroredCommits,
  contains = createTagContainment(),
} = {}) {
  const { releaseByVersion, tickets } = await fetchPipeline(request, releaseId);
  const releaseTags = publishedTags();
  const sorted = releaseTags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t.trim())).map((t) => t.trim());
  const rank = new Map(sorted.map((t, i) => [t, i]));
  report(`Considering ${tickets.length} ticket(s) across ${releaseByVersion.size} release(s).`);

  const numbers = tickets.map(privatePrNumbers);
  const mergeShas = await lookupMergeShas(numbers.flat(), mergeSha);
  const bySha = new Map();
  function versionForPr(number) {
    const sha = mergeShas.get(number);
    if (!sha) return null;
    if (!bySha.has(sha)) {
      bySha.set(
        sha,
        resolveShippedVersion({
          privateSha: sha,
          stableTags: sorted,
          findMirroredCommits,
          contains,
        }),
      );
    }
    return bySha.get(sha);
  }

  const plans = tickets.map((ticket, index) => {
    const { evidence, shippedTag } = resolveTicket(numbers[index], rank, versionForPr);
    const plan = planTicketReconciliation({
      attachedReleases: ticket.attachedReleases,
      publishedStableTags: rank,
      shippedTag,
      evidence,
      releaseByVersion,
    });
    return { ticket, plan };
  });

  for (const { ticket, plan } of plans) {
    if (plan.action === 'noop') continue;
    const attached = ticket.attachedReleases.map((r) => r.name).join(', ');
    report(
      `${live ? 'APPLY' : 'DRY '} ${ticket.identifier}: ${plan.action} (${plan.reason}) [was: ${attached}]`,
    );
    if (!live || (plan.add.length === 0 && plan.remove.length === 0)) continue;
    const result = await request(
      `mutation($id:String!,$in:IssueUpdateInput!){ issueUpdate(id:$id,input:$in){ success } }`,
      { id: ticket.id, in: { addedReleaseIds: plan.add, removedReleaseIds: plan.remove } },
    );
    if (result.issueUpdate?.success !== true)
      throw new Error(`Linear did not confirm the update for ${ticket.identifier}`);
  }

  return plans;
}

async function main() {
  const live = process.env.STAMP_MODE === 'live';
  if (!process.env.LINEAR_API_KEY) {
    log('::notice::LINEAR_API_KEY is not set - nothing to reconcile.');
    return;
  }
  const deadline = Number(process.env.STAMP_DEADLINE_MS ?? Infinity);
  const counts = summarize(
    await reconcile({
      live,
      releaseId: process.env.LINEAR_RELEASE_ID,
      request: (query, variables) => linear(query, variables, { deadline }),
      mergeSha: (ref) => prMergeSha(ref, { deadline }),
      publishedTags: () => realPublishedReleaseTags(undefined, deadline),
    }),
  );
  log(
    `${live ? 'Applied' : 'Dry run'}: ${counts.attach} attach, ${counts.reattach} reattach, ` +
      `${counts.skip} skipped, ${counts.noop} already correct.`,
  );
  if (!live) log('Set STAMP_MODE=live to apply.');
  console.log(JSON.stringify({ live, counts }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`::error::stamp-by-containment: ${err.message}`);
    recordFailureOutputs(err, process.env.GITHUB_OUTPUT);
    process.exit(1);
  });
}
