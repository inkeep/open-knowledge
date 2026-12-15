import { type ClientLink, createORPCClient, ORPCError } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { StandardLinkOptions } from '@orpc/client/standard';
import { RequestValidationLinkPlugin, ResponseValidationLinkPlugin } from '@orpc/contract/plugins';
import { createCompleteBrainReadClient } from './assembly.ts';
import { type BrainReadClient, brainReadsContract } from './contract.ts';

export interface BrainReadsClientOptions {
  readonly url: string;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly maxResponseBytes?: number;
  readonly maxAssembledBytes?: number;
}

export interface BrainReadsLinkClientOptions {
  readonly link: ClientLink<object>;
  readonly maxResponseBytes?: number;
  readonly maxAssembledBytes?: number;
}

export function createBrainReadsClient(
  options: BrainReadsClientOptions | BrainReadsLinkClientOptions,
): BrainReadClient {
  const maxResponseBytes = options.maxResponseBytes ?? 2 * 1024 * 1024;
  const maxAssembledBytes = options.maxAssembledBytes ?? 64 * 1024 * 1024;
  for (const value of [maxResponseBytes, maxAssembledBytes]) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new TypeError('Client byte limits must be positive safe integers.');
  }
  if ('link' in options) {
    const validation = [
      new RequestValidationLinkPlugin<object>(brainReadsContract),
      new ResponseValidationLinkPlugin<object>(brainReadsContract),
    ].reduce<StandardLinkOptions<object>>((linkOptions, plugin) => plugin.init(linkOptions), {});
    const link: ClientLink<object> = {
      async call(path, input, call) {
        call.signal?.throwIfAborted();
        const output = await options.link.call(path, input, call);
        call.signal?.throwIfAborted();
        if (isAsyncIterator(output)) return boundedIterator(output, maxResponseBytes);
        if (new TextEncoder().encode(JSON.stringify(output)).byteLength > maxResponseBytes)
          throw new ORPCError('RESOURCE_EXHAUSTED', {
            message: 'The project read response exceeds the client byte limit.',
          });
        return output;
      },
    };
    return createCompleteBrainReadClient(
      createORPCClient<BrainReadClient>(link, { interceptors: validation.interceptors }),
      { maxAssembledBytes },
    );
  }
  const url = new URL(options.url);
  const client: BrainReadClient = createORPCClient(
    new RPCLink({
      url: `/${url.pathname.slice(1)}${url.search}`,
      origin: url.origin,
      fetch: async (requestUrl, init) => {
        const response = await options.fetch(requestUrl, { ...init, redirect: 'manual' });
        if (!response.body) return response;
        if (response.headers.get('content-type')?.startsWith('text/event-stream'))
          return new Response(boundedEvents(response.body, maxResponseBytes), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            total += part.value.byteLength;
            if (total > maxResponseBytes) {
              await reader.cancel();
              throw new ORPCError('RESOURCE_EXHAUSTED', {
                message: 'The project read response exceeds the client byte limit.',
              });
            }
            chunks.push(part.value);
          }
        } finally {
          reader.releaseLock();
        }
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      },
      plugins: [
        new RequestValidationLinkPlugin(brainReadsContract),
        new ResponseValidationLinkPlugin(brainReadsContract),
      ],
    }),
  );
  return createCompleteBrainReadClient(client, { maxAssembledBytes });
}

function isAsyncIterator(value: unknown): value is AsyncIterator<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function boundedIterator(
  events: AsyncIterator<unknown>,
  maxEventBytes: number,
): AsyncIterableIterator<unknown> {
  return {
    async next() {
      const step = await events.next();
      if (
        !step.done &&
        new TextEncoder().encode(JSON.stringify(step.value)).byteLength > maxEventBytes
      ) {
        await events.return?.();
        throw new ORPCError('RESOURCE_EXHAUSTED', {
          message: 'A streamed project read event exceeds the client byte limit.',
        });
      }
      return step;
    },
    async return(value?: unknown) {
      return (await events.return?.(value)) ?? { done: true, value };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

function boundedEvents(
  body: ReadableStream<Uint8Array>,
  maxEventBytes: number,
): ReadableStream<Uint8Array> {
  let eventBytes = 0;
  let previous = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (const byte of chunk) {
          if (byte === 10 && previous === 10) eventBytes = 0;
          else if (++eventBytes > maxEventBytes)
            throw new ORPCError('RESOURCE_EXHAUSTED', {
              message: 'A streamed project read event exceeds the client byte limit.',
            });
          previous = byte;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}
