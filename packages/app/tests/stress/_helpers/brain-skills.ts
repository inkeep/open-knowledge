import { writeDocumentAt } from '../../write-document.test-helper.ts';

const brainUrl = (baseURL: string, path: string) => `${baseURL}/v1/brains/local/${path}`;

const skillPath = (name: string) => `skills/${encodeURIComponent(name)}`;

const send = (method: string, url: string, body?: unknown) =>
  fetch(url, {
    method,
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export interface BrainSkillCreated {
  readonly path: string;
  readonly created: boolean;
}

export interface BrainSkillFileWritten {
  readonly path: string;
  readonly created: boolean;
}

export async function createBrainSkill(
  baseURL: string,
  name: string,
  body: string,
): Promise<BrainSkillCreated> {
  const res = await send('PUT', brainUrl(baseURL, skillPath(name)), {
    frontmatter: { name, description: `Test fixture for ${name}.` },
    body,
  });
  const text = await res.text();
  if (res.status !== 200 && res.status !== 201)
    throw new Error(`PUT skill failed for ${name}: ${res.status} ${text}`);
  const { path } = JSON.parse(text) as { path: string };
  return { path, created: res.status === 201 };
}

export async function writeBrainSkillFile(
  baseURL: string,
  name: string,
  path: string,
  content: string,
): Promise<BrainSkillFileWritten> {
  const skill = await send('GET', brainUrl(baseURL, skillPath(name)));
  if (skill.status !== 200)
    throw new Error(`GET skill failed for ${name}: ${skill.status} ${await skill.text()}`);
  const dir = ((await skill.json()) as { path: string }).path.replace(/\/SKILL\.md$/, '');
  const documentPath = `${dir}/${path}`;
  const existing = await send(
    'GET',
    brainUrl(baseURL, `documents/content?${new URLSearchParams({ path: documentPath })}`),
  );
  const res = await writeDocumentAt(`${baseURL}/v1/brains/local`, documentPath, {
    content,
    mode: 'replace',
  });
  if (res.status !== 200)
    throw new Error(`document write failed for ${name}/${path}: ${res.status} ${await res.text()}`);
  return { path, created: existing.status === 404 };
}

export async function deleteBrainSkill(baseURL: string, name: string): Promise<void> {
  const skill = await send('GET', brainUrl(baseURL, skillPath(name)));
  if (skill.status === 404) return;
  if (!skill.ok)
    throw new Error(`GET skill failed for ${name}: ${skill.status} ${await skill.text()}`);
  const path = ((await skill.json()) as { path: string }).path.replace(/\/SKILL\.md$/, '');
  const folder = await send(
    'GET',
    brainUrl(baseURL, `folders/lookup?${new URLSearchParams({ path })}`),
  );
  if (!folder.ok)
    throw new Error(`folder lookup failed for ${path}: ${folder.status} ${await folder.text()}`);
  const { id } = (await folder.json()) as { id: string };
  const res = await send(
    'DELETE',
    brainUrl(baseURL, `${skillPath(name)}?${new URLSearchParams({ folderId: id })}`),
  );
  if (res.ok || res.status === 404) return;
  throw new Error(`DELETE skill failed for ${name}: ${res.status} ${await res.text()}`);
}
