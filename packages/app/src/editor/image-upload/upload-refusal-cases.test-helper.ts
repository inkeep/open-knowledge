import {
  type UploadLifecycleProblemType,
  uploadProblemAnswer,
  uploadProblemStatus,
} from '@inkeep/openknowledge-core/uploads';
import { expect } from 'vitest';

export interface UploadRefusalCase {
  readonly name: string;
  readonly fileName: string;
  readonly answersAt: 'create' | 'part';
  readonly status: number;
  readonly problem: {
    readonly type: UploadLifecycleProblemType;
    readonly [field: string]: unknown;
  };
  readonly limit?: string;
  readonly alsoNames?: string;
  readonly nextStep: string;
}

export interface ShownRefusal {
  readonly title: string;
  readonly description: string | undefined;
}

const RENAME = 'Rename the file and add it again.';

export const UPLOAD_REFUSAL_CASES: readonly UploadRefusalCase[] = [
  {
    name: 'too large',
    fileName: 'clip.mov',
    answersAt: 'create',
    status: 400,
    problem: {
      type: 'urn:openknowledge:error:file-too-large',
      title: 'The file is larger than the maximum upload size.',
      limitBytes: 5 * 1024 ** 3,
    },
    limit: '5 GiB',
    nextStep: 'Choose a smaller file, or make this one smaller and add it again.',
  },
  {
    name: 'quota',
    fileName: 'backup.zip',
    answersAt: 'create',
    status: 507,
    problem: {
      type: 'urn:openknowledge:error:storage-quota-exceeded',
      title: 'This upload would take the brain past its storage limit.',
      limitBytes: 100_000_000_000,
      usedBytes: 99_500_000_000,
      requestedBytes: 900_000_000,
    },
    limit: '100 GB',
    nextStep: 'Delete files the brain no longer needs, then add it again.',
  },
  {
    name: 'rate',
    fileName: 'busy.png',
    answersAt: 'part',
    status: 429,
    problem: {
      type: 'urn:openknowledge:error:rate-limited',
      title: 'Too many open uploads. Retry shortly.',
    },
    nextStep: 'Wait a moment, then add the file again.',
  },
  {
    name: 'name',
    fileName: 'CON.png',
    answersAt: 'create',
    status: 409,
    problem: {
      type: 'urn:openknowledge:error:asset-name-refused',
      title: 'The file name cannot be used in the destination folder.',
      nameReason: 'reserved_device_name',
    },
    nextStep: RENAME,
  },
  {
    name: 'path',
    fileName: 'id_rsa.png',
    answersAt: 'create',
    status: 409,
    problem: {
      type: 'urn:openknowledge:error:asset-name-refused',
      title: 'The file name cannot be used in the destination folder.',
      nameReason: 'secret_path',
    },
    nextStep:
      'Credentials stay on your computer. If this file holds none, rename it and add it again.',
  },
  {
    name: 'case clash',
    fileName: 'photo.png',
    answersAt: 'create',
    status: 409,
    problem: {
      type: 'urn:openknowledge:error:asset-name-refused',
      title: 'The file name cannot be used in the destination folder.',
      nameReason: 'case_clash',
      clashesWith: 'Photo.png',
    },
    alsoNames: 'Photo.png',
    nextStep: RENAME,
  },
];

export function refusalResponse(refusal: UploadRefusalCase): Response {
  if (refusal.answersAt === 'create') {
    const { title, ...problem } = refusal.problem;
    const { code, data } = uploadProblemAnswer(problem);
    return Response.json(
      { defined: true, code, message: title, ...(data === undefined ? {} : { data }) },
      { status: uploadProblemStatus(problem.type) },
    );
  }
  return new Response(JSON.stringify({ ...refusal.problem, status: refusal.status }), {
    status: refusal.status,
    headers: {
      'content-type': 'application/problem+json',
      ...(refusal.status === 429 ? { 'retry-after': '1' } : {}),
    },
  });
}

const BYTE_SIZE = /\d[\d.,]*\s?(?:B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)\b/;

export function expectRefusalShown(refusal: UploadRefusalCase, shown: ShownRefusal): void {
  expect(shown.title).toContain(refusal.fileName);
  if (refusal.limit === undefined) {
    expect(shown.title).not.toMatch(BYTE_SIZE);
  } else {
    expect(shown.title).toMatch(BYTE_SIZE);
    expect(shown.title).toContain(refusal.limit);
  }
  if (refusal.alsoNames !== undefined) expect(shown.title).toContain(refusal.alsoNames);
  expect(shown.description).toBe(refusal.nextStep);
}
