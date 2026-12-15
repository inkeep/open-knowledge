import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { LOCAL_ENDPOINT_HOST } from '../../local-api/endpoint.ts';

const PEM_CERTIFICATE =
  /-----BEGIN CERTIFICATE-----(?<base64>[A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/;

function certificateDer(pem: string): Buffer | undefined {
  const base64 = PEM_CERTIFICATE.exec(pem)?.groups?.base64;
  return base64 === undefined ? undefined : Buffer.from(base64, 'base64');
}

function sha256Fingerprint(encoded: Buffer): string {
  return Array.from(createHash('sha256').update(encoded).digest(), (byte) =>
    byte.toString(16).padStart(2, '0').toUpperCase(),
  ).join(':');
}

export function certificateFingerprint256(pem: string): string {
  const encoded = certificateDer(pem);
  if (encoded === undefined) throw new TypeError('The text holds no PEM certificate.');
  return sha256Fingerprint(encoded);
}

export type LocalEndpointCertificateVerdict = 'accept' | 'refuse' | 'engine';

export function localEndpointCertificateVerdict(
  presented: { readonly hostname: string; readonly pem: string },
  delivered: { readonly fingerprint256: string } | null,
): LocalEndpointCertificateVerdict {
  if (presented.hostname !== LOCAL_ENDPOINT_HOST) return 'engine';
  const encoded = certificateDer(presented.pem);
  return delivered !== null &&
    encoded !== undefined &&
    sha256Fingerprint(encoded) === delivered.fingerprint256
    ? 'accept'
    : 'refuse';
}

export interface LocalEndpointCertificate {
  readonly certificatePem: string;
  readonly keyPem: string;
}

const OBJECT_IDENTIFIERS = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extendedKeyUsage: '2.5.29.37',
  serverAuthentication: '1.3.6.1.5.5.7.3.1',
  subjectAlternativeName: '2.5.29.17',
} as const;

const VALID_FROM_UTC_TIME = '700101000000Z';

const NO_WELL_DEFINED_EXPIRATION = '99991231235959Z';

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 0x100)) bytes.unshift(rest % 0x100);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...content: readonly Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function sequence(...content: readonly Buffer[]): Buffer {
  return der(0x30, ...content);
}

function objectIdentifier(dotted: string): Buffer {
  const [first = 0, second = 0, ...arcs] = dotted.split('.').map(Number);
  const bytes = [40 * first + second];
  for (const arc of arcs) {
    const group = [arc % 0x80];
    for (let high = Math.floor(arc / 0x80); high > 0; high = Math.floor(high / 0x80))
      group.unshift((high % 0x80) | 0x80);
    bytes.push(...group);
  }
  return der(0x06, Buffer.from(bytes));
}

function extension(identifier: string, critical: boolean, value: Buffer): Buffer {
  return sequence(
    objectIdentifier(identifier),
    ...(critical ? [der(0x01, Buffer.from([0xff]))] : []),
    der(0x04, value),
  );
}

export function makeLocalEndpointCertificate(): LocalEndpointCertificate {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const algorithm = sequence(objectIdentifier(OBJECT_IDENTIFIERS.ecdsaWithSha256));
  const name = sequence(
    der(
      0x31,
      sequence(
        objectIdentifier(OBJECT_IDENTIFIERS.commonName),
        der(0x0c, Buffer.from(LOCAL_ENDPOINT_HOST, 'utf8')),
      ),
    ),
  );
  const toBeSigned = sequence(
    der(0xa0, der(0x02, Buffer.from([0x02]))),
    der(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    algorithm,
    name,
    sequence(
      der(0x17, Buffer.from(VALID_FROM_UTC_TIME, 'ascii')),
      der(0x18, Buffer.from(NO_WELL_DEFINED_EXPIRATION, 'ascii')),
    ),
    name,
    publicKey,
    der(
      0xa3,
      sequence(
        extension(OBJECT_IDENTIFIERS.basicConstraints, true, sequence()),
        extension(OBJECT_IDENTIFIERS.keyUsage, true, der(0x03, Buffer.from([0x07, 0x80]))),
        extension(
          OBJECT_IDENTIFIERS.extendedKeyUsage,
          false,
          sequence(objectIdentifier(OBJECT_IDENTIFIERS.serverAuthentication)),
        ),
        extension(
          OBJECT_IDENTIFIERS.subjectAlternativeName,
          false,
          sequence(der(0x87, Buffer.from(LOCAL_ENDPOINT_HOST.split('.').map(Number)))),
        ),
      ),
    ),
  );
  const signature = sign('sha256', toBeSigned, privateKey);
  const certificate = sequence(toBeSigned, algorithm, der(0x03, Buffer.from([0x00]), signature));
  return { certificatePem: new X509Certificate(certificate).toString(), keyPem: privateKey };
}
