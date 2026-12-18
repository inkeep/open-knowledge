'use strict';

const { subscribe } = require('node:diagnostics_channel');
const { appendFileSync, readdirSync } = require('node:fs');
const { ServerResponse } = require('node:http');
const { join, posix } = require('node:path');

const CONTENT_DIR = process.env.OK_TEST_CONTENT_DIR;
const PAGE_CREATE = /^\/v1\/brains\/[^/]+\/documents$/;
const REQUEST_ID_HEADER = 'x-request-id';
const SKIPPED = new Set(['.git', '.openknowledge/local']);

function inventory(contentDir) {
  const paths = [];
  function visit(folder) {
    for (const entry of readdirSync(join(contentDir, folder), { withFileTypes: true })) {
      const path = posix.join(folder, entry.name);
      if (SKIPPED.has(path)) continue;
      paths.push(path);
      if (entry.isDirectory()) visit(path);
    }
  }
  visit('');
  return paths;
}

function appendRecord(log, text) {
  try {
    appendFileSync(log, text);
  } catch (error) {
    process.emitWarning(`worker content request recorder could not write ${log}: ${String(error)}`);
  }
}

function headerIn(headers, name) {
  if (Array.isArray(headers)) {
    for (let index = 0; index + 1 < headers.length; index += 2) {
      if (String(headers[index]).toLowerCase() === name) return headers[index + 1];
    }
    return undefined;
  }
  if (headers === null || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

function storedPathOf(chunks) {
  const answer = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  const path = answer?.document?.path;
  return typeof path === 'string' && path !== '' ? path : null;
}

function bodyChunk(chunk, encoding) {
  if (typeof chunk === 'string')
    return Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf-8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return undefined;
}

function recordPageCreates(contentDir) {
  const log = `${contentDir}.requests.jsonl`;
  appendRecord(log, '');
  const arrived = new WeakMap();
  const answers = new WeakMap();
  subscribe('http.server.request.start', ({ request, response }) => {
    if (request.method !== 'POST') return;
    const path = new URL(request.url ?? '/', 'http://worker-server').pathname;
    if (!PAGE_CREATE.test(path)) return;
    answers.set(response, { id: undefined, chunks: [] });
    try {
      arrived.set(response, { method: request.method, path, before: inventory(contentDir) });
    } catch (error) {
      arrived.set(response, { method: request.method, path, before: null, error: String(error) });
    }
  });
  const writeHead = ServerResponse.prototype.writeHead;
  ServerResponse.prototype.writeHead = function writeHeadAfterRecording(statusCode, ...rest) {
    const request = arrived.get(this);
    if (request !== undefined) {
      arrived.delete(this);
      const headers = typeof rest[0] === 'string' ? rest[1] : rest[0];
      const id = headerIn(headers, REQUEST_ID_HEADER) ?? this.getHeader(REQUEST_ID_HEADER);
      const answer = answers.get(this);
      if (answer !== undefined && id !== undefined) answer.id = String(id);
      if (id !== undefined)
        appendRecord(log, `${JSON.stringify({ id: String(id), ...request })}\n`);
    }
    return writeHead.call(this, statusCode, ...rest);
  };
  const write = ServerResponse.prototype.write;
  ServerResponse.prototype.write = function writeAfterCollecting(chunk, ...rest) {
    const answer = answers.get(this);
    const collected = answer === undefined ? undefined : bodyChunk(chunk, rest[0]);
    if (collected !== undefined) answer.chunks.push(collected);
    return write.call(this, chunk, ...rest);
  };
  const end = ServerResponse.prototype.end;
  ServerResponse.prototype.end = function endAfterRecording(chunk, ...rest) {
    const answer = answers.get(this);
    if (answer === undefined) return end.call(this, chunk, ...rest);
    answers.delete(this);
    const collected = bodyChunk(chunk, rest[0]);
    if (collected !== undefined) answer.chunks.push(collected);
    const result = end.call(this, chunk, ...rest);
    if (answer.id !== undefined) {
      let stored = null;
      let error;
      try {
        stored = storedPathOf(answer.chunks);
      } catch (cause) {
        error = String(cause);
      }
      appendRecord(
        log,
        `${JSON.stringify({ id: answer.id, stored, ...(error === undefined ? {} : { error }) })}\n`,
      );
    }
    return result;
  };
}

if (CONTENT_DIR !== undefined && CONTENT_DIR !== '') recordPageCreates(CONTENT_DIR);
