import { describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import { bodyIssues, invalidType } from "./issues.ts";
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

  it("requires issue inspection for multiple fields or an opaque body without re-reading getters", async () => {
    const integer = { type: "integer" };
    const schema = { type: "object", properties: { x: integer, y: integer } };
    const content = { "application/json": { schema } };
    const send = await transport("3.1.2", [{ requestBody: { content } }]);
    const invalid = "Invalid request body";

    const inspect = vi.fn<ReturnType<typeof bodyIssues>>(
      bodyIssues(invalidType("number", "x"))
    );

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

    for (const input of [{ body }, opaque]) {
      await expect(send(0, input, invalid)).rejects.toThrow(
        /inspectRejection/u
      );
      await expect(send(0, input, invalid, inspect)).resolves.toStrictEqual({
        hooks: "",
      });
    }

    expect(inspect).toHaveBeenCalledTimes(2);
    expect(fieldReads).toBe(2);
    expect(bodyReads).toBe(2);

    for (const value of [{ x: "bad" }, [1, 2], "bad"]) {
      await expect(send(0, { body: value }, invalid)).resolves.toStrictEqual({
        hooks: "",
      });
    }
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
  });
});
