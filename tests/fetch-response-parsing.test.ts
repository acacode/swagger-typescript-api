import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";

describe.each([
  { disableThrowOnError: false, unwrapResponseData: false },
  { disableThrowOnError: false, unwrapResponseData: true },
  { disableThrowOnError: true, unwrapResponseData: false },
  { disableThrowOnError: true, unwrapResponseData: true },
])("Fetch response parsing with %j", (options) => {
  let output: string;
  let Api: Awaited<ReturnType<typeof importClient>>;

  async function importClient() {
    const client = await import(
      pathToFileURL(path.join(output, "Api.js")).href
    );
    return client.Api;
  }

  beforeAll(async () => {
    output = await fs.mkdtemp(
      path.join(process.cwd(), ".fetch-response-parsing-"),
    );
    await generateApi({
      ...options,
      output,
      httpClientType: "fetch",
      toJS: true,
      silent: true,
      spec: {
        openapi: "3.0.3",
        info: { title: "Items", version: "1.0.0" },
        paths: {
          "/items": {
            get: {
              operationId: "listItems",
              responses: {
                "200": {
                  description: "Items",
                  content: {
                    "application/json": { schema: { type: "object" } },
                  },
                },
              },
            },
          },
        },
      },
    });
    Api = await importClient();
  });

  afterAll(async () => {
    if (output) await fs.rm(output, { recursive: true, force: true });
  });

  async function expectResponse(
    request: Promise<unknown>,
    response: Response,
    data: unknown,
    error: unknown,
    failed = false,
  ) {
    if (failed && !options.disableThrowOnError) {
      await expect(request).rejects.toBe(response);
    } else if (options.unwrapResponseData) {
      await expect(request).resolves.toEqual(data);
    } else {
      await expect(request).resolves.toBe(response);
    }
    expect(response).toMatchObject({ data, error });
    expect(response.bodyUsed).toBe(false);
  }

  test.each([
    { body: '{"id":1}', data: { id: 1 } },
    { body: "null", data: null },
    { body: "false", data: false },
    { body: "0", data: 0 },
  ])("decodes JSON body $body", async ({ body, data }) => {
    const response = new Response(body);
    const api = new Api({ customFetch: async () => response });

    await expectResponse(api.items.listItems(), response, data, null);
    expect(await response.text()).toBe(body);
  });

  test.each([
    { status: 200, body: "" },
    { status: 200, body: " \r\n\t " },
    { status: 200, body: "<html>Login required</html>" },
    { status: 201, body: '{"id":' },
  ])("reports malformed JSON for status $status", async ({ status, body }) => {
    const response = new Response(body, { status });
    const api = new Api({ customFetch: async () => response });

    await expectResponse(
      api.items.listItems(),
      response,
      null,
      expect.any(SyntaxError),
      true,
    );
    expect(await response.text()).toBe(body);
  });

  test.each([
    { status: 204, method: "GET", format: "json" },
    { status: 205, method: "GET", format: "json" },
    { status: 200, method: "HEAD", format: "json" },
    { status: 404, method: "head", format: "json" },
    { status: 204, method: "GET", format: "blob" },
    { status: 205, method: "GET", format: "text" },
    { status: 200, method: "HEAD", format: "arrayBuffer" },
    { status: 204, method: "GET", format: "formData" },
  ])(
    "skips $format parsing for $method status $status",
    async ({ status, method, format }) => {
      const response = new Response(null, { status });
      const api = new Api({
        customFetch: async () => response,
        baseApiParams: { format, method },
      });

      await expectResponse(
        api.request({ path: "/items" }),
        response,
        null,
        null,
        !response.ok,
      );
    },
  );

  test.each([
    { format: "json", error: new DOMException("Aborted", "AbortError") },
    { format: "text", error: new TypeError("Stream failed") },
    { format: "blob", error: new TypeError("Stream failed") },
    { format: "arrayBuffer", error: null },
  ])("reports $format stream failures", async ({ format, error }) => {
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(error);
        },
      }),
    );
    const api = new Api({ customFetch: async () => response });

    await expectResponse(
      api.request({ path: "/items", method: "GET", format }),
      response,
      null,
      error,
      true,
    );
  });

  test.each([
    { body: '{"message":"Invalid item"}', error: { message: "Invalid item" } },
    { body: "", error: expect.any(SyntaxError) },
    { body: "invalid", error: expect.any(SyntaxError) },
  ])("preserves HTTP errors with body $body", async ({ body, error }) => {
    const response = new Response(body, { status: 400 });
    const api = new Api({ customFetch: async () => response });

    await expectResponse(api.items.listItems(), response, null, error, true);
    expect(await response.text()).toBe(body);
  });

  test("decodes JSON errors for a requested blob", async () => {
    const problem = { title: "Invalid item" };
    const response = new Response(JSON.stringify(problem), {
      status: 400,
      headers: { "Content-Type": "application/problem+json; charset=utf-8" },
    });
    const api = new Api({ customFetch: async () => response });

    await expectResponse(
      api.request({ path: "/items", method: "GET", format: "blob" }),
      response,
      null,
      problem,
      true,
    );
  });

  test("preserves binary success bodies", async () => {
    const response = new Response("%PDF-1.7", {
      headers: { "Content-Type": "application/pdf" },
    });
    const api = new Api({ customFetch: async () => response });
    const result = await api.request({
      path: "/items",
      method: "GET",
      format: "blob",
    });
    const data = options.unwrapResponseData ? result : result.data;

    expect(data).toBeInstanceOf(Blob);
    expect(await data.text()).toBe("%PDF-1.7");
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe("%PDF-1.7");
  });

  test("leaves responses without a requested format readable", async () => {
    const response = new Response("unparsed");
    const api = new Api({ customFetch: async () => response });

    await expectResponse(
      api.request({ path: "/items", method: "GET" }),
      response,
      null,
      null,
    );
    expect(await response.text()).toBe("unparsed");
  });

  test("releases cancellation tokens after parsing fails", async () => {
    const customFetch = vi.fn(async (_url: string, _init: RequestInit) => {
      return new Response("invalid");
    });
    const api = new Api({ customFetch });
    const request = () =>
      api.request({
        path: "/items",
        method: "GET",
        format: "json",
        cancelToken: "items",
      });

    await request().catch(() => undefined);
    const firstSignal = customFetch.mock.calls[0]?.[1].signal;
    api.abortRequest("items");
    expect(firstSignal?.aborted).toBe(false);

    await request().catch(() => undefined);
    const secondSignal = customFetch.mock.calls[1]?.[1].signal;
    expect(secondSignal).toBeInstanceOf(AbortSignal);
    expect(secondSignal).not.toBe(firstSignal);
  });
});
