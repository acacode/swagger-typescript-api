import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { parseMultipartRequest } from "@remix-run/multipart-parser";
import { assert, expect, vi } from "vitest";
import * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, request } from "../../src/runtime/fetch.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

type Version = "2.0" | "3.0.4" | "3.1.2";

interface Operation {
  suffix?: string;
  parameters?: readonly JsonValue[];
  requestBody?: JsonValue;
  consumes?: readonly string[];
}

function api(version: Version, operations: readonly Operation[]) {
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
}

type Input = Parameters<typeof request>[2];

function isRejection(error: TypeError, allowed?: string) {
  if (allowed === undefined || error.message !== allowed) {
    return false;
  }

  if (
    /^Invalid (?:request body|(?:path|header|query|cookie) parameter .*)$/su.test(
      allowed
    )
  ) {
    const { cause } = error;

    return cause instanceof z.core.$ZodError && cause.issues.length > 0;
  }

  return true;
}

// A sibling can fail validation instead of the intended field. Inspect
// only the descriptor and keys, since getters may return different values.
function needsIssueCheck(input: Input) {
  const descriptor = Object.getOwnPropertyDescriptor(input, "body");

  if (!descriptor || !("value" in descriptor)) {
    return true;
  }

  const body: unknown = descriptor.value;

  return z.util.isObject(body) && Object.keys(body).length > 1;
}

type CreateClient = (options: ClientOptions) => {
  wire: Record<string, (input: Input) => ReturnType<typeof request>>;
};

export async function transport(
  version: Version,
  operations: readonly Operation[]
) {
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source: api(version, operations) }), {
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
    applyCookies(_url, cookies) {
      hooks.push("cookies");
      capture.cookies = cookies;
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
    inspectRejection?: (error: TypeError) => void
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
        !isRejection(error, allowedRejection)
      ) {
        throw error;
      }

      if (
        allowedRejection === "Invalid request body" &&
        !inspectRejection &&
        needsIssueCheck(input)
      ) {
        throw new Error("Provide inspectRejection to check the failing field", {
          cause: error,
        });
      }

      inspectRejection?.(error);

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
