import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { npm } from './release-archive.mjs';
import {
  cargo,
  chunkAttribution,
  claimedAttribution,
  releaseInventory,
  releaseProfile,
} from './release-inventory.mjs';

const text = z.string().min(1);
const hexCommit = z.string().regex(/^[a-f0-9]{40}$/);
const positiveId = z.string().regex(/^[1-9][0-9]*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const coordinates = z.strictObject({
  releaseTag: z.string().regex(/^v1[.](0|[1-9]\d*)[.](0|[1-9]\d*)(-beta[.](0|[1-9]\d*))?$/),
  sourceCommit: hexCommit,
  workflowRevision: hexCommit,
  runId: positiveId,
  runAttempt: positiveId,
  sha256: digest,
  subject: text,
  chunks: z.unknown().optional(),
});

function payload(filename, version, channel) {
  if (filename === `openknowledge-${version}.tgz`)
    return { productFamily: 'cli', platform: 'any', arch: 'any' };
  const prefix = filename.startsWith('OpenKnowledge-Beta-')
    ? 'OpenKnowledge-Beta'
    : 'OpenKnowledge';
  const productFamily =
    prefix === 'OpenKnowledge-Beta' ? 'beta' : channel === 'beta' ? 'legacy-beta' : 'stable';
  const slots = new Map([
    ['arm64.dmg', ['macos', 'arm64']],
    [`${version}-arm64-mac.zip`, ['macos', 'arm64']],
    ['Setup-x64.exe', ['windows', 'x64']],
    ['Setup-arm64.exe', ['windows', 'arm64']],
    ['amd64.deb', ['linux', 'x64']],
    ['arm64.deb', ['linux', 'arm64']],
    ['x86_64.rpm', ['linux', 'x64']],
    ['aarch64.rpm', ['linux', 'arm64']],
  ]);
  const slot = slots.get(filename.slice(prefix.length + 1));
  assert(
    filename.startsWith(`${prefix}-`) && slot && (channel === 'beta' || productFamily === 'stable'),
    'Unknown release payload',
  );
  const [platform, arch] = slot;
  return { productFamily, platform, arch };
}

function bindSubject(input) {
  const { subject, releaseTag, sourceCommit, workflowRevision, runId, runAttempt, sha256 } =
    coordinates.parse(input);
  assert(lstatSync(subject).isFile(), 'Subject must be a regular file');
  const version = releaseTag.slice(1);
  const filename = basename(subject).replace(/^inkeep-openknowledge-/, 'openknowledge-');
  const channel = version.includes('-beta.') ? 'beta' : 'latest';
  const bytes = readFileSync(subject);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, 'Wrong subject SHA-256');
  return {
    bytes,
    identity: {
      publicRepository: 'inkeep/openknowledge',
      releaseTag,
      sourceCommit,
      version,
      channel,
      ...payload(filename, version, channel),
      filename,
      sha256,
      workflowRevision,
      runId,
      runAttempt,
    },
  };
}

export function releaseIdentity(input) {
  return bindSubject(input).identity;
}

function serialNumber(identity) {
  const uuid = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update(JSON.stringify(identity))
    .digest();
  uuid[6] = (uuid[6] & 15) | 0x50;
  uuid[8] = (uuid[8] & 63) | 0x80;
  return `urn:uuid:${uuid.toString('hex', 0, 4)}-${uuid.toString('hex', 4, 6)}-${uuid.toString('hex', 6, 8)}-${uuid.toString('hex', 8, 10)}-${uuid.toString('hex', 10, 16)}`;
}

const emittedChunks = z
  .array(
    z.strictObject({
      path: z.string().regex(/^(dist|project)\/[\w.-]+\.mjs$/),
      sha256: digest,
      size: z.int().positive(),
      packages: z.array(z.tuple([text, text])),
    }),
  )
  .nonempty();

function decodeChunks(chunks) {
  const result = emittedChunks.safeParse(chunks);
  if (!result.success) throw new Error(z.prettifyError(result.error));
  return result.data;
}

export function generateSbom(input) {
  const { identity, bytes } = bindSubject(input);
  const { filename, version, sha256 } = identity;
  const chunks = identity.productFamily === 'cli' ? decodeChunks(input.chunks) : [];
  const profile = releaseProfile(process.cwd(), identity, bytes);
  const observed = profile.cli ? chunkAttribution(profile.cli, chunks) : new Map();
  const components = releaseInventory(process.cwd(), identity, profile, observed);
  const result = `${JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    serialNumber: serialNumber(identity),
    metadata: {
      component: {
        type: 'application',
        name: filename,
        version,
        'bom-ref': `sha256:${sha256}`,
        hashes: [{ alg: 'SHA-256', content: sha256 }],
      },
      properties: Object.entries({ ...identity, ...profile.metadata }).map(([name, value]) => ({
        name,
        value,
      })),
    },
    components,
  })}\n`;
  checkBill(result, identity, profile);
  return result;
}

const hashes = z.tuple([z.strictObject({ alg: z.literal('SHA-256'), content: digest })]);
const properties = z.array(z.strictObject({ name: text, value: text })).nonempty();
const library = { type: z.literal('library'), name: text, version: text };
const pedigree = z.strictObject({
  ancestors: z.tuple([
    z.strictObject({
      ...library,
      pedigree: z.strictObject({
        commits: z.tuple([z.strictObject({ uid: hexCommit, url: text })]),
      }),
    }),
  ]),
  patches: z
    .array(z.strictObject({ type: z.literal('unofficial'), diff: z.strictObject({ url: text }) }))
    .nonempty(),
});
const bill = z.strictObject({
  bomFormat: z.literal('CycloneDX'),
  specVersion: z.literal('1.6'),
  version: z.literal(1),
  serialNumber: z
    .string()
    .regex(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  metadata: z.strictObject({
    properties,
    component: z.strictObject({
      type: z.literal('application'),
      name: text,
      version: text,
      'bom-ref': text,
      hashes,
    }),
  }),
  components: z
    .array(
      z.strictObject({
        ...library,
        properties,
        'bom-ref': text,
        purl: z.string().regex(/^pkg:(npm|cargo)\/[^\s+]+@[^\s+]+$/),
        scope: z.enum(['required', 'optional']).optional(),
        hashes: hashes.optional(),
        pedigree: pedigree.optional(),
      }),
    )
    .nonempty(),
});

const sizeLimit = 16 * 1024 * 1024;

function checkPatchedShell(components, modified) {
  const shells = components.filter((c) => c.name === 'just-bash');
  assert.equal(shells.length, 1, 'Expected one just-bash component');
  const [shell] = shells;
  assert.equal(shell.purl, npm('just-bash', modified.version), 'Wrong just-bash version');
  assert.equal(
    shell['bom-ref'],
    `${shell.purl}#sha256-${modified.hash}`,
    'Wrong just-bash reference',
  );
  assert.deepEqual(
    shell.hashes,
    [{ alg: 'SHA-256', content: modified.hash }],
    'Wrong just-bash hash',
  );
  assert.deepEqual(shell.pedigree, modified.pedigree, 'Wrong just-bash upstream or patch order');
  assert.deepEqual(
    shell.properties.filter((p) => p.name === 'embedded.json.sha256'),
    [{ name: 'embedded.json.sha256', value: modified.inventoryHash }],
    'Wrong just-bash inventory digest',
  );
  assert.deepEqual(
    shell.properties.filter((p) => p.name.startsWith('patch.')),
    modified.properties,
    'Wrong just-bash patch ordinals or digests',
  );
  const parser = components.find((c) => c.purl === npm('fast-xml-parser', modified.parser));
  assert(parser, 'Missing just-bash parser');
  assert.deepEqual(
    parser.properties.filter((p) => p.name === 'embeddedBy' || p.name === 'yq.chunk.sha256'),
    [{ name: 'embeddedBy', value: shell['bom-ref'] }, modified.parserEvidence],
    'Wrong just-bash embedded parser evidence',
  );
}

function checkBill(bytes, identity, profile) {
  assert(Buffer.byteLength(bytes) < sizeLimit, 'SBOM must be smaller than 16 MiB');
  const bom = bill.parse(
    JSON.parse(
      typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    ),
  );
  const values = new Map(bom.metadata.properties.map(({ name, value }) => [name, value]));
  assert.equal(values.size, bom.metadata.properties.length, 'Duplicate release metadata');
  for (const [name, value] of Object.entries({ ...identity, ...profile.metadata }))
    assert.equal(values.get(name), value, `Wrong release ${name}`);
  const subject = bom.metadata.component;
  assert.equal(subject.name, identity.filename);
  assert.equal(subject.version, identity.version);
  assert.equal(subject.hashes[0].content, identity.sha256, 'Wrong subject SHA-256');
  assert.equal(subject['bom-ref'], `sha256:${identity.sha256}`);
  assert.equal(bom.serialNumber, serialNumber(identity), 'Wrong serialNumber');
  const refs = new Set([subject['bom-ref']]);
  for (const component of bom.components) {
    assert(!refs.has(component['bom-ref']), 'Duplicate component reference');
    refs.add(component['bom-ref']);
    const evidence = component.properties.filter((p) => p.name === 'evidence');
    assert(
      evidence.length > 0 && evidence.every((p) => p.value.trim()),
      'Missing component evidence',
    );
    const crate = evidence.some(
      (p) => p.value === 'native-config-runtime' || p.value === 'keyring-snapshot',
    );
    const purl = (crate ? cargo : npm)(component.name, component.version);
    assert.equal(component.purl, purl, 'Wrong component PURL');
    if (component.name !== 'just-bash')
      assert.equal(component['bom-ref'], purl, 'Wrong component reference');
  }
  checkPatchedShell(bom.components, profile.modified);
  if (profile.cli) {
    const addons = bom.components.filter((c) => c.name === '@inkeep/openknowledge-native-config');
    assert.equal(addons.length, 1, 'Expected one native-config component');
    assert.deepEqual(
      addons[0].properties.filter((p) => p.name.endsWith('.sha256')),
      profile.cli.nativeHashes,
      'Wrong native-config target hashes',
    );
  }
  assert.deepEqual(
    bom.components,
    releaseInventory(process.cwd(), identity, profile, claimedAttribution(bom.components)),
    'Component inventory differs from the release profile',
  );
  return bom;
}

export function validateSbom(bytes, input) {
  const { identity, bytes: subject } = bindSubject(input);
  return checkBill(bytes, identity, releaseProfile(process.cwd(), identity, subject));
}

const predicateType = 'https://cyclonedx.org/bom';

export function matchVerifiedStatements(input, results, sidecar) {
  const { identity, bytes } = bindSubject(input);
  const matches = results
    .map((result) => result.verificationResult.statement)
    .filter(
      (statement) =>
        statement._type === 'https://in-toto.io/Statement/v1' &&
        statement.predicateType === predicateType &&
        statement.subject.length === 1 &&
        statement.subject[0].name === identity.filename &&
        statement.subject[0].digest.sha256 === identity.sha256,
    );
  assert(matches.length > 0, 'No matching verified statement');
  const predicate = matches[0].predicate;
  for (const match of matches)
    assert(isDeepStrictEqual(predicate, match.predicate), 'Conflicting verified predicates');
  const profile = releaseProfile(process.cwd(), identity, bytes);
  const bom = checkBill(JSON.stringify(predicate), identity, profile);
  assert(sidecar !== undefined || identity.productFamily === 'cli', 'Desktop requires a sidecar');
  if (sidecar !== undefined)
    assert(
      isDeepStrictEqual(bom, checkBill(sidecar, identity, profile)),
      'The sidecar differs from the verified predicate',
    );
  return bom;
}

const help = `Usage: node .github/scripts/release-sbom.mjs generate|check|verify
  --subject FILE --sha256 HEX --release-tag v1.X.Y[-beta.N]
  --source-commit SHA --workflow-revision SHA --run-id ID --run-attempt NUMBER

Run from the release checkout with its locked workspace tools installed.
generate  Print CycloneDX JSON. For the CLI, first run capture-release-bundle.mjs
          after packing and supply its JSON via --chunks FILE.
check     Check --sidecar FILE against the subject and release. Print the count.
verify    Fetch verified GitHub attestations from the main release workflow and
          print the matching predicate. Supply --sidecar FILE for Desktop.
          For npm the sidecar is optional. Redirect stdout to recover it.
Use the producing build's run coordinates, including on a signing-only retry.
The source commit is the peeled release tag. The workflow revision is independent.
`;

function main(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      subject: { type: 'string' },
      sha256: { type: 'string' },
      'release-tag': { type: 'string' },
      'source-commit': { type: 'string' },
      'workflow-revision': { type: 'string' },
      'run-id': { type: 'string' },
      'run-attempt': { type: 'string' },
      chunks: { type: 'string' },
      sidecar: { type: 'string' },
    },
  });
  if (values.help) return help;
  const [mode] = positionals;
  assert(positionals.length === 1 && ['generate', 'check', 'verify'].includes(mode), help);
  const input = coordinates.parse({
    subject: values.subject,
    sha256: values.sha256,
    releaseTag: values['release-tag'],
    sourceCommit: values['source-commit'],
    workflowRevision: values['workflow-revision'],
    runId: values['run-id'],
    runAttempt: values['run-attempt'],
  });
  if (mode === 'generate') {
    assert(values.sidecar === undefined, 'Use stdout to save a generated bill');
    const chunks =
      values.chunks === undefined ? undefined : JSON.parse(readFileSync(values.chunks, 'utf8'));
    return generateSbom({ ...input, chunks });
  }
  assert(values.chunks === undefined, 'Only generate accepts --chunks');
  let sidecar;
  if (values.sidecar !== undefined) {
    const stat = lstatSync(values.sidecar);
    assert(
      stat.isFile() && stat.size < sizeLimit,
      'Expected a regular sidecar smaller than 16 MiB',
    );
    sidecar = readFileSync(values.sidecar);
  }
  if (mode === 'check') {
    assert(sidecar, 'Check requires --sidecar');
    const bom = validateSbom(sidecar, input);
    return `${JSON.stringify({ components: bom.components.length, serialNumber: bom.serialNumber })}\n`;
  }
  const identity = releaseIdentity(input);
  const workflow = identity.productFamily === 'cli' ? 'release' : 'desktop-release';
  const repo = identity.publicRepository;
  const results = execFileSync(
    'gh',
    [
      'attestation',
      'verify',
      resolve(input.subject),
      '--repo',
      repo,
      '--predicate-type',
      predicateType,
      '--format',
      'json',
      '--signer-digest',
      input.workflowRevision,
      '--cert-identity',
      `https://github.com/${repo}/.github/workflows/${workflow}.yml@refs/heads/main`,
    ],
    { maxBuffer: sizeLimit * 3, timeout: 120000, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  return `${JSON.stringify(matchVerifiedStatements(input, JSON.parse(results.toString('utf8')), sidecar))}\n`;
}

if (import.meta.main) process.stdout.write(main(process.argv.slice(2)));
