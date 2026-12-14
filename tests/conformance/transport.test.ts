import { describe, expect, it } from "vitest";
import * as z from "zod/mini";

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
