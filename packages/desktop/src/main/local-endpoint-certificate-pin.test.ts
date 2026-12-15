import { X509Certificate } from 'node:crypto';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { describe, expect, it } from 'vitest';
import {
  type CertificateVerifyingSession,
  installLocalEndpointCertificatePin,
} from './local-endpoint-certificate-pin.ts';

const ACCEPT = 0;
const REFUSE = -2;
const ENGINE = -3;

type VerifyProc = Parameters<CertificateVerifyingSession['setCertificateVerifyProc']>[0];

function sessionStandIn() {
  const installed: VerifyProc[] = [];
  const session: CertificateVerifyingSession = {
    setCertificateVerifyProc: (proc) => {
      installed.push(proc);
    },
  };
  const verify = (hostname: string, pem: string): number => {
    expect(installed).toHaveLength(1);
    const [proc] = installed;
    let answer: number | undefined;
    proc?.({ hostname, certificate: { data: pem } }, (result) => {
      answer = result;
    });
    return answer ?? Number.NaN;
  };
  return { session, verify };
}

function delivered(pem: string) {
  return { fingerprint256: new X509Certificate(pem).fingerprint256 };
}

describe('installLocalEndpointCertificatePin', () => {
  const endpoint = makeLocalEndpointCertificate().certificatePem;
  const other = makeLocalEndpointCertificate().certificatePem;

  it('accepts the endpoint’s delivered certificate on 127.0.0.1', () => {
    const { session, verify } = sessionStandIn();
    installLocalEndpointCertificatePin(session, () => delivered(endpoint));
    expect(verify('127.0.0.1', endpoint)).toBe(ACCEPT);
  });

  it('refuses any other certificate on 127.0.0.1', () => {
    const { session, verify } = sessionStandIn();
    installLocalEndpointCertificatePin(session, () => delivered(endpoint));
    expect(verify('127.0.0.1', other)).toBe(REFUSE);
  });

  it('refuses every certificate on 127.0.0.1 while none has been delivered', () => {
    const { session, verify } = sessionStandIn();
    installLocalEndpointCertificatePin(session, () => null);
    expect(verify('127.0.0.1', endpoint)).toBe(REFUSE);
    expect(verify('127.0.0.1', other)).toBe(REFUSE);
  });

  it('gives the engine’s own answer for every other host', () => {
    const { session, verify } = sessionStandIn();
    installLocalEndpointCertificatePin(session, () => delivered(endpoint));
    expect(verify('localhost', endpoint)).toBe(ENGINE);
    expect(verify('example.com', other)).toBe(ENGINE);
  });

  it('judges against the certificate delivered at the time of the check', () => {
    const { session, verify } = sessionStandIn();
    let current = delivered(endpoint);
    installLocalEndpointCertificatePin(session, () => current);
    current = delivered(other);
    expect(verify('127.0.0.1', other)).toBe(ACCEPT);
    expect(verify('127.0.0.1', endpoint)).toBe(REFUSE);
  });
});
