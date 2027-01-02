import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import type { Source } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { contents, doc, pets } from "../support.ts";
import { temporaryDirectory } from "../temporary.ts";

function jsDoc(code: string, declaration: RegExp) {
  for (const match of code.matchAll(/\/\*\*(?<text>.*?)\*\//gsu)) {
    const next = code.slice(match.index + match[0].length).trimStart();

    if (declaration.test(next)) {
      return (match.groups?.["text"] ?? "")
        .replaceAll(/^[ \t]*\*[ \t]+/gmu, "")
        .replaceAll(/\s+/gu, " ")
        .trim();
    }
  }

  return "";
}

const methods = {
  current: { deprecated: false },
  legacy: { deprecated: true },
  plain: {},
};

async function checkMethods(flags: Record<string, { deprecated?: boolean }>) {
  const paths = Object.fromEntries(
    Object.entries(flags).map(([operationId, options]) => {
      const get = {
        operationId,
        tags: ["api"],
        responses: { 204: { description: "Done" } },
        ...options,
      };

      return [`/${operationId}`, { get }];
    })
  );

  const result = await pets({ source: doc({ openapi: "3.0.3", paths }) });

  for (const [method, { deprecated }] of Object.entries(flags)) {
    const input = `${method.charAt(0).toUpperCase()}${method.slice(1)}Input`;

    const targets = [
      [method, "api.ts", new RegExp(`^${method}\\s*:`, "u")],
      [
        input,
        "contracts.ts",
        new RegExp(`^export\\s+type\\s+${input}\\s*=`, "u"),
      ],
    ] as const;

    for (const [name, file, declaration] of targets) {
      const comment = jsDoc(contents(result, file), declaration);
      expect(comment, `JSDoc on ${name}`).toContain(`@request GET:/${method}`);
      expect(
        comment.split(" ").includes("@deprecated"),
        `@deprecated on ${name}`
      ).toBe(deprecated === true);
    }
  }
}

const states = [
  { name: "On", value: "on", description: "Start */ here" },
  { name: "Off", value: "off", description: "Stop here" },
];

async function checkState(members: typeof states) {
  const State = {
    type: "string",
    enum: members.map((member) => member.value),
    "x-enum-descriptions": members.map((member) => member.description),
  };

  const source = schemaDocument("3.0.3", { State });
  const result = await pets({ source, client: false });
  const state = /\bconst\s+State\s*=\s*\{(?<body>[^}]*)\}/u;
  const body = state.exec(contents(result))?.groups?.["body"] ?? "";

  for (const { name, description } of members) {
    const member = new RegExp(`^${name}\\s*:`, "u");
    expect(jsDoc(body, member), `JSDoc on State.${name}`).toBe(
      description.replaceAll("*/", "*\\/")
    );
  }

  const expected = Object.fromEntries(
    members.map(({ name, value }) => [name, value])
  );

  const issues = await consumerDiagnostics(
    result,
    `type Values = Assert<Equal<typeof api.State, ${JSON.stringify(expected)}>>;`
  );

  expect(issues).toStrictEqual([]);
}

async function checkStatus(
  source: Source,
  description: string,
  values: string[]
) {
  const result = await pets({ source, client: false });

  const model = /\btype\s+Pet\s*=[^;{]*\{(?<body>[^}]*)\}/u;
  const pet = model.exec(contents(result))?.groups?.["body"] ?? "";

  expect(jsDoc(pet, /^status\s*\?\s*:/u), "JSDoc on Pet.status").toBe(
    description
  );

  const literals = values.map((value) => JSON.stringify(value)).join(" | ");

  const issues = await consumerDiagnostics(
    result,
    `type Status = Assert<Equal<api.Pet["status"], ${literals} | undefined>>;`
  );

  expect(issues).toStrictEqual([]);
}

describe("Generated annotations", () => {
  it("marks only deprecated methods and inputs", async () => {
    expect.hasAssertions();
    await checkMethods(methods);
  });

  it("marks only the deprecated Swagger query parameter", async () => {
    const source: Source = {
      kind: "file",
      path: "tests/spec/deprecated/schema.json",
    };

    const code = contents(await pets({ source, client: false }));

    expect(jsDoc(code, /^tags\?\s*:/u)).toBe("tags to filter by @deprecated");
    expect(jsDoc(code, /^limit\?\s*:/u)).toBe(
      "maximum number of results to return"
    );
    expect(jsDoc(code, /^page\?\s*:/u)).toBe("collection page number");
  });

  it("keeps Swagger parameter deprecation on the request body", async () => {
    const body = {
      name: "pet",
      in: "body",
      deprecated: true,
      description: "Old payload",
      schema: { type: "string" },
    };

    const post = {
      parameters: [body],
      responses: { 204: { description: "Done" } },
    };

    const result = await pets({
      source: doc({ swagger: "2.0", paths: { "/pets": { post } } }),
    });

    expect(jsDoc(contents(result, "contracts.ts"), /^body\?\s*:/u)).toBe(
      "Old payload @deprecated"
    );
  });

  it("keeps parameter deprecation with local descriptions and whole queries", async () => {
    const schema = { type: "string" };

    const Id = {
      name: "id",
      in: "path",
      required: true,
      schema,
      description: "Shared id",
      deprecated: true,
    };

    const parameters = [
      { $ref: "#/components/parameters/Id", description: "Local */ id" },
    ];

    const get = {
      parameters: [
        {
          name: "q",
          in: "querystring",
          deprecated: true,
          content: { "application/json": { schema } },
        },
      ],
      responses: { 204: { description: "Done" } },
    };

    const result = await pets({
      source: doc({
        openapi: "3.2.1",
        components: { parameters: { Id } },
        paths: { "/pets/{id}": { parameters, get } },
      }),
    });

    const code = contents(result, "contracts.ts");
    expect(jsDoc(code, /^id\s*:/u)).toBe("Local *\\/ id @deprecated");
    expect(jsDoc(code, /^query\?\s*:/u)).toBe("@deprecated");
    expect(contents(result, "pets.ts")).not.toContain("deprecated");
  });

  it("documents formats, patterns, examples and defaults on their fields", async () => {
    const path = join(await temporaryDirectory(), "pet.yaml");
    await writeFile(
      path,
      `openapi: 3.1.0
paths: {}
components:
  schemas:
    Pet:
      type: object
      properties:
        code: { type: string, description: Code, format: sku, pattern: "^a.*/", example: "a*/" }
        id: { type: integer, format: int64, default: 0, example: 9007199254740993 }
        active: { type: boolean, default: false }
        data: { default: null, example: { note: "*/" } }`
    );

    const result = await pets({
      source: { kind: "file", path },
      client: false,
    });

    const code = contents(result);

    expect(jsDoc(code, /^code\?\s*:/u)).toBe(
      'Code @format sku @pattern ^a.*\\/ @example "a*\\/"'
    );
    expect(jsDoc(code, /^id\?\s*:/u)).toBe(
      "@format int64 @default 0 @example 9007199254740993"
    );
    expect(jsDoc(code, /^active\?\s*:/u)).toBe("@default false");
    expect(jsDoc(code, /^data\?\s*:/u)).toBe(
      '@default null @example {"note":"*\\/"}'
    );
    await expect(
      consumerDiagnostics(result, "const pet: api.Pet = {};")
    ).resolves.toStrictEqual([]);
  });

  it("keeps hexadecimal YAML defaults exact in JSDoc", async () => {
    const path = join(await temporaryDirectory(), "id.yaml");
    await writeFile(
      path,
      `openapi: 3.1.0
components:
  schemas:
    Id: { type: integer, format: int64, default: 0x20000000000001 }`
    );

    const code = contents(
      await pets({ source: { kind: "file", path }, client: false })
    );

    expect(jsDoc(code, /^export type Id\b/u)).toBe(
      "@format int64 @default 9007199254740993"
    );
  });

  it("preserves the digits of integers inside JSON examples and defaults", async () => {
    const path = join(await temporaryDirectory(), "ids.json");
    await writeFile(
      path,
      `{
        "openapi": "3.1.0",
        "paths": {},
        "components": { "schemas": { "Batch": {
          "type": "object",
          "properties": {
            "ids": {
              "type": "array",
              "items": { "type": "integer", "format": "int64" },
              "default": [-9007199254740993],
              "example": [9007199254740993]
            },
            "owner": { "type": "object", "example": { "id": 9007199254740993 } }
          }
        } } }
      }`
    );

    const code = contents(
      await pets({ source: { kind: "file", path }, client: false })
    );

    expect(jsDoc(code, /^ids\?\s*:/u)).toBe(
      "@default [-9007199254740993] @example [9007199254740993]"
    );
    expect(jsDoc(code, /^owner\?\s*:/u)).toBe(
      '@example {"id":9007199254740993}'
    );
  });

  it.each(["json", "yaml"])(
    "keeps integral decimal and exponent examples exact in %s files",
    async (format) => {
      const path = join(await temporaryDirectory(), `ids.${format}`);

      const fields = `{
        "id": {"default": 9007199254740993.0, "example": 9007199254740993e0},
        "data": {"example": [-9.007199254740993E+15, 90071992547409930e-1, "1e18", 1.25]}
      }`;

      const batch = `{"type": "object", "properties": ${fields}}`;

      await writeFile(
        path,
        format === "json"
          ? `{"openapi":"3.1.0","components":{"schemas":{"Batch":${batch}}}}`
          : `openapi: 3.1.0\ncomponents:\n  schemas:\n    Batch: ${batch}`
      );

      const code = contents(
        await pets({ source: { kind: "file", path }, client: false })
      );

      expect(jsDoc(code, /^id\?\s*:/u)).toBe(
        "@default 9007199254740993 @example 9007199254740993"
      );
      expect(jsDoc(code, /^data\?\s*:/u)).toBe(
        '@example [-9007199254740993,9007199254740993,"1e18",1.25]'
      );
    }
  );

  it("keeps each schema example on one JSDoc line", async () => {
    const label = { type: "string", example: "a\u2028b\u2029c" };
    const price = { type: "integer", examples: [0, 42] };

    const source = schemaDocument("3.1.2", {
      Pet: { type: "object", properties: { label, price } },
    });

    const code = contents(await pets({ source, client: false }));

    expect(jsDoc(code, /^label\?\s*:/u)).toBe('@example "a\\u2028b\\u2029c"');
    expect(jsDoc(code, /^price\?\s*:/u)).toBe("@example 0 @example 42");
  });

  it("keeps escaped descriptions on their enum constants", async () => {
    expect.hasAssertions();
    await checkState(states);
  });

  it("documents Pet.status and preserves its literal values", async () => {
    expect.hasAssertions();
    await checkStatus(
      { kind: "file", path: "tests/spec/enumNamesAsValues/inline-schema.json" },
      "pet status in the store",
      ["available", "pending", "sold"]
    );
  });

  it(
    "keeps annotations with their declarations as flags and enum members vary",
    { timeout: 30_000 },
    async () => {
      expect.hasAssertions();
      await new Hegel(async (tc) => {
        const flag = gs.sampledFrom(Object.values(methods));

        await checkMethods({
          current: tc.draw(flag),
          legacy: tc.draw(flag),
          plain: tc.draw(flag),
        });

        const values = tc
          .draw(gs.permutations(["sold", "reserved", "available"]))
          .slice(0, tc.draw(gs.integers({ minValue: 2, maxValue: 3 })));

        const description = tc.draw(
          gs.text({ alphabet: "abc水", minSize: 1, maxSize: 15 })
        );

        const paused = { name: "Paused", value: "paused", description };

        await checkState(tc.draw(gs.permutations([...states, paused])));

        const properties = {
          previous: { type: "string", description: "Earlier" },
          status: { type: "string", enum: values, description },
        };

        const source = schemaDocument("3.0.3", {
          Pet: { type: "object", properties },
        });

        await checkStatus(source, description, values);
      })
        .settings({ testCases: 12 })
        .databaseKey("sta.generated-annotations")
        .run();
    }
  );
});
