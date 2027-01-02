import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it } from "vitest";

import { transport } from "../conformance/transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };

const properties = {
  ids: list,
  "tag+&": list,
  "tag *~+": list,
  filter: { type: "object", additionalProperties: text },
  link: text,
};

const schema = { type: "object", properties };

const encoding = {
  ids: { explode: false },
  "tag+&": { style: "form" },
  filter: { style: "form", explode: false },
  link: { allowReserved: true },
};

const content = { "application/x-www-form-urlencoded": { schema, encoding } };

const reserved = gs.text({ alphabet: "&#+= []é水", maxSize: 12 });
const component = gs.text({ alphabet: "abc09,+&%= /?#|[]é水", maxSize: 16 });

describe("Generated URL-encoded forms", () => {
  it.each(["3.0.4", "3.1.2"] as const)(
    "distinguishes data from delimiters in OpenAPI %s",
    async (version) => {
      const send = await transport(version, [{ requestBody: { content } }]);

      await new Hegel(async (tc) => {
        const ids = tc.draw(gs.arrays(component, { minSize: 2, maxSize: 5 }));
        const key = `k,${tc.draw(component)}`;
        const value = tc.draw(component);
        const suffix = tc.draw(reserved);

        const body = {
          ids,
          "tag+&": ids,
          "tag *~+": ids,
          filter: { [key]: value },
          link: `/?%2b%zz${suffix}`,
        };

        const { request } = await send(0, { body });
        assert.isDefined(request);
        const raw = Buffer.from(await request.arrayBuffer()).toString("utf-8");
        const items = ids.map(encodeURIComponent);
        expect(raw).toBe(
          [
            `ids=${items.join(",")}`,
            ...items.map((item) => `tag%2B%26=${item}`),
            ...items.map(
              (item) => `tag+*%7E%2B=${item.replaceAll("%20", "+")}`
            ),
            `filter=${encodeURIComponent(key)},${encodeURIComponent(value)}`,
            `link=/?%2b%25zz${encodeURIComponent(suffix)}`,
          ].join("&")
        );
      })
        .settings({ testCases: 50 })
        .databaseKey(`sta.form-encoding.${version}`)
        .run();
    }
  );
});
