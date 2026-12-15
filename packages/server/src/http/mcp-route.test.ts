import { describe, expect, test, vi } from 'vitest';
import { BRAIN_MCP_PAGE_NOT_ADMITTED_REMEDIATION } from '../ingress-policy.ts';
import { makeCaptureRes, makeSyntheticReq, parseProblem } from '../synthetic-http.test-helper.ts';
import { createBrainMcpDispatch } from './mcp-route.ts';

const log = {
  error: vi.fn(),
  warn: () => {},
  info: () => {},
  debug: () => {},
  child: () => log,
};

describe('the folder brain MCP route names its loopback-only rule when it refuses an origin', () => {
  const handle = vi.fn(async () => new Response('reached'));
  const dispatch = createBrainMcpDispatch(handle, log as never);

  test.each([
    { kind: 'another machine', origin: 'http://notes.example.com' },
    { kind: 'another site', origin: 'https://docs.example.com' },
  ])('from $kind', ({ origin }) => {
    const { res, captured } = makeCaptureRes();
    dispatch(
      makeSyntheticReq({ method: 'POST', url: '/brain-mcp', host: '127.0.0.1:4000', origin }),
      res,
    );
    expect(captured.status).toBe(403);
    expect(parseProblem(captured.body)).toMatchObject({
      type: 'urn:openknowledge:error:invalid-origin',
      title: 'Origin not allowed.',
      detail: BRAIN_MCP_PAGE_NOT_ADMITTED_REMEDIATION,
    });
    expect(handle).not.toHaveBeenCalled();
  });
});
