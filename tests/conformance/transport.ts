import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { parseMultipartRequest } from "@remix-run/multipart-parser";
import { assert, expect, vi } from "vitest";
import * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { request } from "../../src/runtime/fetch.ts";
import type { ClientOptions } from "../../src/runtime/types.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

type Version = "2.0" | "3.0.4" | "3.1.2" | "3.2.1";

interface Operation {
  suffix?: string;
  parameters?: readonly JsonValue[];
  requestBody?: JsonValue;
  consumes?: readonly string[];
}

export function wireDocument(
  version: Version,
  operations: readonly Operation[]
) {
  const securitySchemes = {
    key: { type: "apiKey", in: "header", name: "X-Auth" },
  };

  const paths: Raw = {};

  for (const [index, operation] of operations.entries()) {
    const { suffix = "", parameters = [], consumes, requestBody } = operation;
    const operationId = `op${index}`;
    paths[`/${operationId}${suffix}`] = {
      post: {
        tags: ["wire"],
        operationId,
        parameters: [...parameters],
        ...(consumes && { consumes: [...consumes] }),
        ...(requestBody !== undefined && { requestBody }),
        responses: { 204: { description: "Sent" } },
      },
    };
  }

  return doc({
    ...(version === "2.0"
      ? { swagger: version, securityDefinitions: securitySchemes }
      : { openapi: version, components: { securitySchemes } }),
    info: { title: "Wire", version: "1" },
    security: [{ key: [] }],
    paths,
  });
}

interface Capture {
  hooks: string;
  request?: Request;
  cookies?: object;
  cookieHeader?: string;
}

type Input = Parameters<typeof request>[2];

const validationDiagnostic =
  /^Invalid (?:request body|(?:path|header|query|querystring|cookie) parameter .*)$/su;

type CreateClient = (options: ClientOptions) => {
  wire: Record<string, (input: Input) => ReturnType<typeof request>>;
};

export async function transport(
  version: Version,
  operations: readonly Operation[]
) {
  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source: wireDocument(version, operations) }), {
    directory,
  });

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const hooks: string[] = [];
  let capture: Capture;

  const client = createClient({
    baseUrl: "https://wire.test",
    authorize() {
      hooks.push("authorize");

      return { key: { headers: { "X-Auth": "ok" } } };
    },
    applyCookies(_url, cookies, _headers, header) {
      hooks.push("cookies");
      capture.cookies = cookies;

      if (header !== undefined) {
        capture.cookieHeader = header;
      }
    },
    async fetch(message) {
      hooks.push("fetch");
      assert.instanceOf(message, Request);
      capture.request = message;

      return await Promise.resolve(new Response(null, { status: 204 }));
    },
  });

  return async (
    index: number,
    input: Input,
    allowedRejection?: string,
    inspectRejection?: (error: TypeError) => void | Promise<void>
  ) => {
    const send = client.wire[`op${index}`];
    assert.isDefined(send);
    hooks.length = 0;
    capture = { hooks: "" };

    try {
      await send(input);
    } catch (error) {
      if (
        !(error instanceof TypeError) ||
        hooks.length > 0 ||
        allowedRejection === undefined ||
        error.message !== allowedRejection
      ) {
        throw error;
      }

      if (validationDiagnostic.test(allowedRejection)) {
        const { cause } = error;

        if (!(cause instanceof z.core.$ZodError) || cause.issues.length === 0) {
          throw error;
        }

        if (!inspectRejection) {
          throw new Error(`Missing inspectRejection for ${allowedRejection}`, {
            cause: error,
          });
        }
      }

      await inspectRejection?.(error);

      return capture;
    }

    capture.hooks = hooks.join(",");
    expect(capture.hooks).toBe(
      capture.cookies ? "authorize,cookies,fetch" : "authorize,fetch"
    );
    assert.isDefined(capture.request);
    expect(capture.request.method).toBe("POST");
    expect(capture.request.headers.get("X-Auth")).toBe("ok");

    return capture;
  };
}

export async function parts(request: Request) {
  expect(request.headers.get("Content-Type")).toMatch(
    /^multipart\/form-data;/iu
  );
  const fields = [];

  for await (const part of parseMultipartRequest(request)) {
    fields.push(part);
  }

  return fields;
}
