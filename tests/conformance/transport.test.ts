import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type { ValidationCheck } from "./issues.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { transport } from "./transport.ts";

describe("Transport failures before authorisation", () => {
  it("propagates a broken getter even when it mimics a request diagnostic", async () => {
    const schema = { type: "object", required: ["x"] };
    const content = { "application/json": { schema } };
    const send = await transport("3.1.2", [{ requestBody: { content } }]);

    const invalid = "Invalid request body";
    const header = "Invalid header parameter X-Token";

    for (const [failure, allowed] of [
      [new TypeError("Cannot read properties of undefined")],
      [new TypeError("Conflicting multipart field x")],
      [new TypeError("Expected a file for x")],
      [new TypeError(header), header],
      [new TypeError(invalid), invalid],
      [new TypeError(invalid, { cause: new z.core.$ZodError([]) }), invalid],
    ] as const) {
      const body = {
        get x(): string {
          throw failure;
        },
      };

      await expect(send(0, { body }, allowed)).rejects.toBe(failure);
    }
  });

  it("requires issue inspection for bodies and parameters without re-reading getters", async () => {
    const integer = { type: "integer" };
    const schema = { type: "object", properties: { x: integer, y: integer } };
    const content = { "application/json": { schema } };

    const parameters = ["path", "header", "query", "cookie"].map(
      (location) => ({
        in: location,
        name: "n",
        schema: integer,
        required: location === "path",
      })
    );

    const send = await transport("3.1.2", [
      { requestBody: { content } },
      { suffix: "/{n}", parameters },
    ]);

    let fieldReads = 0;
    let bodyReads = 0;

    const body = {
      get x() {
        fieldReads += 1;

        return "bad";
      },
      y: 1,
    };

    const opaque = {
      get body() {
        bodyReads += 1;

        return { x: "bad" };
      },
    };

    const invalid = "Invalid request body";
    const field = invalidType("number", "x");
    const object = invalidType("object");
    const number = invalidType("number");
    const path = { n: 1 };
    const bad = { n: "bad" };

    for (const [index, input, reason, issue] of [
      [0, { body }, invalid, field],
      [0, opaque, invalid, field],
      [0, { body: { x: "bad" } }, invalid, field],
      [0, { body: [1, 2] }, invalid, object],
      [0, { body: "bad" }, invalid, object],
      [1, { path: bad }, "Invalid path parameter n", number],
      [1, { path, headers: bad }, "Invalid header parameter n", number],
      [1, { path, query: bad }, "Invalid query parameter n", number],
      [1, { path, cookies: bad }, "Invalid cookie parameter n", number],
    ] as const) {
      await expect(send(index, input, reason)).rejects.toThrow(
        /inspectRejection/u
      );

      const check = vi.fn<ValidationCheck>(validationIssues(issue));

      const inspect = async (error: TypeError) => {
        await setImmediate();
        check(error);
      };

      await expect(send(index, input, reason, inspect)).resolves.toStrictEqual({
        hooks: "",
      });
      expect(check).toHaveBeenCalledOnce();
    }

    expect(fieldReads).toBe(2);
    expect(bodyReads).toBe(2);
  });

  it("rejects a missing parameter at the wrong location", async () => {
    const schema = { type: "string" };

    const parameters = [
      { in: "header", name: "color", required: true, schema },
    ];

    const send = await transport("3.1.2", [{ parameters }]);

    await expect(send(0, {}, "Missing query parameter color")).rejects.toThrow(
      /^Missing header parameter color$/u
    );
    await expect(
      send(0, {}, "Missing header parameter color")
    ).resolves.toStrictEqual({ hooks: "" });
  });
});
