import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import { transport } from "../conformance/transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };
const schema = { type: "object", properties: { tag: list } };

describe("OpenAPI 3.2 form and cookie encodings", () => {
  it("distinguishes form spaces from cookie escapes and preserves raw cookie bytes", async () => {
    const content = { "application/x-www-form-urlencoded": { schema } };

    const parameters = [
      { in: "querystring", name: "query", content },
      { in: "cookie", name: "tag", schema: list },
      { in: "cookie", name: "raw", style: "cookie", schema: text },
    ];

    const send = await transport("3.2.1", [{ parameters }]);

    await new Hegel(async (tc) => {
      const tag = tc.draw(
        gs.arrays(gs.text({ alphabet: "abc% +&=,#;水", maxSize: 12 }), {
          minSize: 1,
          maxSize: 4,
        })
      );

      const raw = tc.draw(gs.text({ alphabet: "a!%2C=+&~", maxSize: 12 }));

      const { request, cookieHeader } = await send(0, {
        query: { tag },
        cookies: { tag, raw },
      });

      const pairs = tag.map((value) => `tag=${encodeURIComponent(value)}`);
      expect(request?.url).toBe(
        `https://wire.test/op0?${pairs.join("&").replaceAll("%20", "+")}`
      );
      expect(cookieHeader).toBe([...pairs, `raw=${raw}`].join("; "));
      expect(request?.headers.has("cookie")).toBeFalsy();
    })
      .settings({ testCases: 50 })
      .databaseKey("sta.parameters32")
      .run();
  });
});
