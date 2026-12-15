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
  const { skill, created } = JSON.parse(text) as { skill: { path: string }; created: boolean };
  if (res.status !== (created ? 201 : 200))
    throw new Error(`PUT skill for ${name} answered ${res.status} with created ${created}`);
  return { path: skill.path, created };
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
  const docName = `${dir}/${path}`;
  const existing = await send(
    'GET',
    brainUrl(baseURL, `documents/content?${new URLSearchParams({ path: docName })}`),
  );
  const res = await writeDocumentAt(`${baseURL}/v1/brains/local`, docName, {
    content,
    mode: 'replace',
  });
  if (res.status !== 200)
    throw new Error(`document write failed for ${name}/${path}: ${res.status} ${await res.text()}`);
  return { path, created: existing.status === 404 };
}

export async function deleteBrainSkill(baseURL: string, name: string): Promise<void> {
  const res = await send('DELETE', brainUrl(baseURL, skillPath(name)));
  if (res.ok || res.status === 404) return;
  throw new Error(`DELETE skill failed for ${name}: ${res.status} ${await res.text()}`);
}
