import { createPrivateKey, X509Certificate } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  certificateFingerprint256,
  localEndpointCertificateVerdict,
  makeLocalEndpointCertificate,
} from './certificate.ts';

const ENDPOINT_CERTIFICATE = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBfzCCASWgAwIBAgIUMHvckyq0sgPCRmmrjD11yw1xCiQwCgYIKoZIzj0EAwIw',
  'FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTExMzAxMzcxMFoYDzIxMjYxMDIw',
  'MDEzNzEwWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO',
  'PQMBBwNCAAQ9r6Aaa1SA249RHkDQaAa3Ikx9QUmGsjrejIpzs8QG0G0pGEY8SlTV',
  '2g6wWodzyY+4vOp41aldqVhzkiysTHCfo1MwUTAdBgNVHQ4EFgQU5jCWVifqoRLz',
  'eVhv5VYGz6AGspMwDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA4G',
  'A1UdDwEB/wQEAwIHgDAKBggqhkjOPQQDAgNIADBFAiEA/i1Su0jACJu61dX7+poT',
  'XOKwvef3qdQhpDFzxOGTlckCICQmQF/VgVDYA6jLwtexqj5Chd/PDH368vhJrGjN',
  'xnDy',
  '-----END CERTIFICATE-----',
].join('\n');

const ENDPOINT_CERTIFICATE_OPENSSL_SHA256 =
  '55:1A:FE:73:DD:03:67:9B:E3:2C:39:94:40:5C:FE:D3:78:0F:C1:12:98:0C:07:A2:88:4F:B5:59:A1:7B:46:C6';

const OTHER_CERTIFICATE = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBfzCCASWgAwIBAgIUNxjc4W3ypPJFKXqW3MLbqelhIj0wCgYIKoZIzj0EAwIw',
  'FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTExMzAxMzcxMFoYDzIxMjYxMDIw',
  'MDEzNzEwWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO',
  'PQMBBwNCAAQpU+57DrDLFLp0FpN78Z1fQAWl+2MskSQFRBP4YKPUDwRcz6x6jIIn',
  'FTWGAJrv9fPebIaqVtukkbD6Moo/0hFbo1MwUTAdBgNVHQ4EFgQUYlpi9LN6WL3Z',
  'BmW7PmKkLEMMIjEwDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA4G',
  'A1UdDwEB/wQEAwIHgDAKBggqhkjOPQQDAgNIADBFAiEAyF7/GTaOOc5ocnIUwIC8',
  'gshbTpSQtY6rZXqNbP5XOUkCIF5O4/tJWUkoV6xwXPOtxmfNGAG196w7dgpggwjK',
  'QXje',
  '-----END CERTIFICATE-----',
].join('\n');

const OTHER_CERTIFICATE_OPENSSL_SHA256 =
  '23:35:6A:73:F5:6C:15:67:EB:6D:80:45:69:EF:17:E9:54:3E:23:15:FE:CA:36:25:4F:68:DA:33:A0:B5:26:CB';

function withNonMinimalSerial(pem: string): string {
  const der = Buffer.from(new X509Certificate(pem).raw);
  const versionThenSerialTag = Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02, 0x02]);
  const serialStart = der.indexOf(versionThenSerialTag) + versionThenSerialTag.length + 1;
  der[serialStart] = 0x00;
  const body = der.toString('base64').replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN CERTIFICATE-----\n${body}-----END CERTIFICATE-----\n`;
}

describe("a certificate's fingerprint", () => {
  test('is the SHA-256 of its DER bytes as uppercase hex pairs joined by colons', () => {
    expect(certificateFingerprint256(ENDPOINT_CERTIFICATE)).toBe(
      ENDPOINT_CERTIFICATE_OPENSSL_SHA256,
    );
    expect(certificateFingerprint256(OTHER_CERTIFICATE)).toBe(OTHER_CERTIFICATE_OPENSSL_SHA256);
  });
});

describe('matching the certificate a window is shown', () => {
  const delivered = { fingerprint256: ENDPOINT_CERTIFICATE_OPENSSL_SHA256 };

  test('accepts the delivered certificate on 127.0.0.1', () => {
    expect(
      localEndpointCertificateVerdict(
        { hostname: '127.0.0.1', pem: ENDPOINT_CERTIFICATE },
        delivered,
      ),
    ).toBe('accept');
  });

  test.each([
    ['another certificate', OTHER_CERTIFICATE, delivered],
    ['any certificate before one is delivered', ENDPOINT_CERTIFICATE, null],
  ])('refuses %s on 127.0.0.1', (_, pem, expected) => {
    expect(localEndpointCertificateVerdict({ hostname: '127.0.0.1', pem }, expected)).toBe(
      'refuse',
    );
  });

  test('refuses on 127.0.0.1 a certificate the runtime cannot read', () => {
    const pem = withNonMinimalSerial(ENDPOINT_CERTIFICATE);
    expect(() => new X509Certificate(pem)).toThrow('illegal padding');

    expect(localEndpointCertificateVerdict({ hostname: '127.0.0.1', pem }, delivered)).toBe(
      'refuse',
    );
  });

  test.each([
    ['the delivered certificate on localhost', 'localhost', ENDPOINT_CERTIFICATE, delivered],
    ['the delivered certificate on another host', 'pages.example', ENDPOINT_CERTIFICATE, delivered],
    ['another certificate on another host', 'pages.example', OTHER_CERTIFICATE, delivered],
    ['a certificate on another host before one is delivered', 'localhost', OTHER_CERTIFICATE, null],
  ])('gives the engine its own answer for %s', (_, hostname, pem, expected) => {
    expect(localEndpointCertificateVerdict({ hostname, pem }, expected)).toBe('engine');
  });
});

describe('the certificate the endpoint makes at each launch', () => {
  test('names only 127.0.0.1, has a P-256 key, serves TLS and is signed by its own key', () => {
    const { certificatePem, keyPem } = makeLocalEndpointCertificate();
    const certificate = new X509Certificate(certificatePem);

    expect(certificate.subjectAltName).toBe('IP Address:127.0.0.1');
    expect(certificate.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(certificate.checkHost('localhost')).toBeUndefined();
    expect(certificate.ca).toBe(false);
    expect(certificate.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1']);
    expect(certificate.publicKey.asymmetricKeyDetails).toMatchObject({ namedCurve: 'prime256v1' });
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
  });
});
