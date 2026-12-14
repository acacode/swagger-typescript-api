import { describe, expect, it } from "vitest";

import { transport } from "./transport.ts";

describe("Transport failures before authorisation", () => {
  it("propagates a broken getter even when it mimics a request diagnostic", async () => {
    const schema = { type: "object", required: ["x"] };
    const content = { "application/json": { schema } };
    const send = await transport("3.1.2", [{ requestBody: { content } }]);

    for (const message of [
      "Cannot read properties of undefined",
      "Invalid request body",
      "Conflicting multipart field x",
    ]) {
      const failure = new TypeError(message);

      const body = {
        get x(): string {
          throw failure;
        },
      };

      await expect(send(0, { body })).rejects.toBe(failure);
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
