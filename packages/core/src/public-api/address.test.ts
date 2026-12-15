import { describe, expect, it } from 'vitest';
import { LOCAL_BRAIN_ALIAS } from '../public-api-values.ts';
import { cloudBrainApiAddress, publicApiBrainAddress } from './address.ts';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';

describe('cloudBrainApiAddress', () => {
  it('addresses a cloud brain under its /brains/ path, by its id, whichever form it is given in', () => {
    const expected = {
      origin: 'https://cloud.example',
      basePath: `/brains/${BRAIN_ID}`,
      projectId: BRAIN_ID,
    };
    expect(cloudBrainApiAddress(`https://cloud.example/projects/${BRAIN_ID}`)).toStrictEqual(
      expected,
    );
    expect(cloudBrainApiAddress(`https://cloud.example/brains/${BRAIN_ID}`)).toStrictEqual(
      expected,
    );
    expect(
      cloudBrainApiAddress(`https://cloud.example/projects/${BRAIN_ID.toUpperCase()}/notes/a?x=1`),
    ).toStrictEqual(expected);
  });

  it.each([
    'http://127.0.0.1:4100',
    'https://cloud.example/acme/handbook',
    'http://cloud.example/projects/11111111-1111-4111-8111-111111111111',
    'not a link',
  ])('is not a cloud project address for %s', (url) => {
    expect(cloudBrainApiAddress(url)).toBeNull();
  });
});

describe('publicApiBrainAddress', () => {
  it('addresses a cloud project the way cloudBrainApiAddress does', () => {
    const url = `https://cloud.example/projects/${BRAIN_ID}//`;
    expect(publicApiBrainAddress(url)).toStrictEqual(cloudBrainApiAddress(url));
  });

  it('addresses any other server at its root through the local project alias', () => {
    expect(publicApiBrainAddress('http://127.0.0.1:4100')).toStrictEqual({
      origin: 'http://127.0.0.1:4100',
      projectId: LOCAL_BRAIN_ALIAS,
    });
    expect(publicApiBrainAddress('http://127.0.0.1:4100///')).toStrictEqual({
      origin: 'http://127.0.0.1:4100',
      projectId: LOCAL_BRAIN_ALIAS,
    });
  });

  it('keeps any other server path as the base path, without trailing slashes, query or fragment', () => {
    expect(publicApiBrainAddress('https://cloud.example/acme/handbook/?tab=1#top')).toStrictEqual({
      origin: 'https://cloud.example',
      basePath: '/acme/handbook',
      projectId: LOCAL_BRAIN_ALIAS,
    });
  });
});
