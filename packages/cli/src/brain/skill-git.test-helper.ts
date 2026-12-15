import { execFileSync, spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

function fixtureGit(cwd: string, args: string[], home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && key !== 'GIT_CONFIG_NOSYSTEM') delete env[key];
  }
  return execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: 'pipe' });
}

export async function startSkillGitFixture(home: string, source: string) {
  fixtureGit(source, ['init', '-q'], home);
  fixtureGit(source, ['add', '.'], home);
  fixtureGit(
    source,
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Fixture',
    ],
    home,
  );
  const repositories = join(home, 'repositories');
  await mkdir(repositories);
  fixtureGit(home, ['clone', '-q', '--bare', source, join(repositories, 'skills.git')], home);
  const secret = 'US016_SYNTHETIC_PRIVATE_GIT_CREDENTIAL';
  const credentials = `Basic ${Buffer.from(`fixture:${secret}`).toString('base64')}`;
  let authorized = 0;
  let challenges = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture');
    const privateRepo = url.pathname.startsWith('/private/');
    if (privateRepo && request.headers.authorization !== credentials) {
      challenges++;
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' });
      response.end();
      return;
    }
    if (privateRepo) authorized++;
    const input: Buffer[] = [];
    for await (const chunk of request) input.push(Buffer.from(chunk));
    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_PROJECT_ROOT: repositories,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname.replace(/^\/(?:private|public)/, ''),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        CONTENT_LENGTH: String(Buffer.concat(input).length),
        REMOTE_USER: privateRepo ? 'fixture' : '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.concat(input));
    child.once('error', () => {
      response.writeHead(500);
      response.end();
    });
    child.once('close', () => {
      if (response.writableEnded) return;
      const result = Buffer.concat(output);
      const split = result.indexOf('\r\n\r\n');
      if (split < 0) {
        response.writeHead(500);
        response.end();
        return;
      }
      for (const line of result.subarray(0, split).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const name = line.slice(0, colon),
          value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') response.statusCode = Number(value.split(' ')[0]);
        else response.setHeader(name, value);
      }
      response.end(result.subarray(split + 4));
    });
  });
  await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Git fixture did not bind');
  const helper = join(home, 'git-credential-fixture');
  await writeFile(
    helper,
    `#!/bin/sh\nif [ "$1" = get ]; then printf 'username=fixture\npassword=${secret}\n'; fi\n`,
    { mode: 0o700 },
  );
  await writeFile(join(home, '.gitconfig'), `[credential]\n\thelper = ${helper}\n`, {
    mode: 0o600,
  });
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    secret,
    credentialHelper: helper,
    publicUrl: `${origin}/public/skills.git`,
    privateUrl: `${origin}/private/skills.git`,
    get authorized() {
      return authorized;
    },
    get challenges() {
      return challenges;
    },
    close: () =>
      new Promise<void>((accept, reject) =>
        server.close((error) => (error ? reject(error) : accept())),
      ),
  };
}
