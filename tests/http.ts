import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";

import { onTestFinished } from "vitest";

import { isString } from "../src/input/values.ts";

export async function listen(
  handle: (url: URL, request: IncomingMessage) => Response | Promise<Response>
) {
  let failure: Error | undefined;

  const server = createServer((request, reply) => {
    async function respond() {
      try {
        const response = await handle(
          new URL(request.url ?? "/", origin),
          request
        );

        reply.writeHead(response.status, Object.fromEntries(response.headers));
        reply.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        failure ??= new Error("HTTP fixture failed", { cause: error });
        reply.destroy();
      }
    }

    void respond();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();

    if (failure) {
      throw failure;
    }
  });
  const address = server.address();

  if (address === null || isString(address)) {
    throw new Error("Expected a local TCP port");
  }

  const origin = new URL(`http://127.0.0.1:${address.port}`);

  return origin;
}
