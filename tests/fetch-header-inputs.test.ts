import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";

const headerShapes = {
  record: (values: Record<string, string>) => ({ ...values }),
  tuples: (values: Record<string, string>) => Object.entries(values),
  headers: (values: Record<string, string>) => new Headers(values),
};

test("Fetch clients preserve every HeadersInit shape and header precedence", async () => {
  const output = await fs.mkdtemp(
    path.join(process.cwd(), ".fetch-header-inputs-"),
  );
  try {
    await generateApi({
      output,
      httpClientType: "fetch",
      toJS: true,
      silent: true,
      spec: {
        openapi: "3.0.3",
        info: { title: "Headers", version: "1.0.0" },
        paths: {
          "/headers/check": {
            get: {
              operationId: "check",
              responses: { "204": { description: "Checked" } },
            },
          },
        },
      },
    });
    const { Api, ContentType } = await import(
      pathToFileURL(path.join(output, "Api.js")).href
    );
    const customFetch = vi.fn(async (_url: string, _init: RequestInit) => {
      return new Response(null, { status: 204 });
    });
    const sentHeaders = () => {
      const headers = customFetch.mock.lastCall?.[1].headers;
      expect(headers).toBeInstanceOf(Headers);
      return Object.fromEntries(new Headers(headers));
    };

    const reportedApi = new Api({
      customFetch,
      baseApiParams: { headers: new Headers({ "X-Base": "base" }) },
    });
    await reportedApi.headers.check({ headers: [["X-Request", "request"]] });
    expect(sentHeaders()).toEqual({ "x-base": "base", "x-request": "request" });

    for (const [baseShape, base] of Object.entries(headerShapes)) {
      for (const [requestShape, request] of Object.entries(headerShapes)) {
        for (const [securityShape, security] of Object.entries(headerShapes)) {
          const inputs = [
            base({
              "X-Base": "base",
              "X-Override": "base",
              "X-Request-Wins": "base",
              "Content-Type": "application/base",
            }),
            request({
              "X-Request": "request",
              "x-override": "request",
              "x-request-wins": "request",
              "content-type": "application/request",
            }),
            security({
              "X-Security": "security",
              "X-OVERRIDE": "security",
              "CONTENT-TYPE": "application/security",
            }),
          ];
          const originals = inputs.map((headers) =>
            Object.fromEntries(new Headers(headers)),
          );
          const api = new Api({
            customFetch,
            baseApiParams: { headers: inputs[0] },
            securityWorker: () => ({ headers: inputs[2] }),
          });
          const context = `${baseShape}/${requestShape}/${securityShape}`;
          const expected = {
            "x-base": "base",
            "x-request": "request",
            "x-security": "security",
            "x-override": "security",
            "x-request-wins": "request",
            "content-type": "application/security",
          };

          await api.headers.check({ headers: inputs[1], secure: true });
          expect(sentHeaders(), context).toEqual(expected);

          await api.headers.check({
            headers: inputs[1],
            secure: true,
            type: ContentType.Json,
          });
          expect(sentHeaders(), context).toEqual({
            ...expected,
            "content-type": "application/json",
          });

          await api.headers.check({
            headers: inputs[1],
            secure: true,
            type: ContentType.FormData,
          });
          expect(sentHeaders(), context).toEqual(expected);
          expect(
            inputs.map((headers) => Object.fromEntries(new Headers(headers))),
            context,
          ).toEqual(originals);
        }
      }
    }

    const api = new Api({ customFetch });
    await api.headers.check();
    expect(sentHeaders()).toEqual({});
    await api.headers.check({ type: ContentType.FormData });
    expect(sentHeaders()).toEqual({});
    await api.headers.check({ type: ContentType.Json });
    expect(sentHeaders()).toEqual({ "content-type": "application/json" });
    await api.headers.check({
      headers: [
        ["X-Repeated", "first"],
        ["x-repeated", "second"],
      ],
    });
    expect(sentHeaders()).toEqual({ "x-repeated": "first, second" });
  } finally {
    await fs.rm(output, { recursive: true, force: true });
  }
});
