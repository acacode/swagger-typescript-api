import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { compileConsumer } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { doc, pets, schemaVersions } from "../support.ts";

const multipart = "multipart/form-data";
const urlencoded = "application/x-www-form-urlencoded";

const profiles = [
  { openapi: "3.1.2", type: multipart },
  { openapi: "3.2.1", type: multipart },
  { openapi: "3.2.1", type: urlencoded },
];

type Profile = (typeof profiles)[number];

const samples = ["Q", "雪 +&", "{}", "12"];
const others = [{}, { id: 1 }, 12, 1.5, false, [], null];

function forms({ openapi, type }: Profile, excluded: string, guards: Raw[]) {
  const paths: Raw = {};
  const schemas: Raw = { Guard: { type: excluded } };

  for (const [index, not] of guards.entries()) {
    const name = `Value${index}`;
    schemas[name] = { type: ["string", excluded], not };

    const schema = {
      type: "object",
      required: ["v"],
      properties: { v: { $ref: `#/components/schemas/${name}` } },
    };

    const content = { [type]: { schema } };

    paths[`/echo/${index}`] = {
      post: {
        operationId: `echo${index}`,
        tags: ["probe"],
        requestBody: { required: true, content },
        responses: { 200: { description: "OK", content } },
      },
    };
  }

  return doc({
    openapi,
    info: { title: "Equivalence", version: "1" },
    components: { schemas },
    paths,
  });
}

async function exercise(profile: Profile, excluded: string, variants: Raw[]) {
  const guards = [{ type: excluded }, ...variants];
  const source = forms(profile, excluded, guards);

  const client = await compileConsumer(
    await pets({ source }),
    `
      export const wire: FormDataEntryValue[][] = [];
      export const replies: unknown[] = [];
      export const accepted: boolean[][] = [];
      const strings = ${JSON.stringify(samples)};
      const answers = strings.toReversed();
      const { probe } = api.createClient({
        baseUrl: "https://example.test",
        async fetch(message) {
          const request = new Request(message);
          const mime = request.headers.get("content-type")?.split(";")[0];
          if (mime !== ${JSON.stringify(profile.type)}) throw new Error("Unexpected request media type");
          const form = await request.formData();
          const v = answers[wire.length % answers.length];
          if (v === undefined) throw new Error("Missing reply fixture");
          wire.push(form.getAll("v"));
          const reply = new ${profile.type === multipart ? "FormData" : "URLSearchParams"}();
          reply.append("v", v);
          return new Response(reply);
        },
      });
      ${guards
        .map(
          (_, i) => `
        type Input${i} = Assert<Equal<api.Echo0Input, api.Echo${i}Input>>;
        type Output${i} = Assert<Equal<api.Echo0Result, api.Echo${i}Result>>;
        accepted.push([...strings, ...${JSON.stringify(others)}]
          .map(value => api.Value${i}Schema.safeParse(value).success));
        for (const v of strings) {
          const {body} = await probe.echo${i}({body: {v}});
          if (body.kind !== "decoded") throw new Error(body.kind);
          replies.push(body.data.v);
        }
      `
        )
        .join("\n")}
    `
  );

  const { accepted, wire, replies } = await vi.importActual<{
    accepted: boolean[][];
    wire: string[][];
    replies: string[];
  }>(pathToFileURL(client).href);

  return { accepted, wire, replies };
}

function expected(variants: Raw[]) {
  const guards = [{}, ...variants];

  return {
    accepted: guards.map(() => [
      ...samples.map(() => true),
      ...others.map(() => false),
    ]),
    wire: guards.flatMap(() => samples.map((v) => [v])),
    replies: guards.flatMap(() => samples.toReversed()),
  };
}

describe.each(profiles)("$openapi $type", (profile) => {
  const object = { type: "object" };

  it("preserves the field contract, validator and codecs under equivalent exclusions", async () => {
    const variants = [
      { ...object, description: "Exclude objects" },
      { ...object, title: "Object" },
      { ...object, $comment: "A comment" },
      { allOf: [object] },
      { anyOf: [object] },
      { not: { not: object } },
      { ...object, minLength: 2 },
    ];

    await expect(exercise(profile, "object", variants)).resolves.toStrictEqual(
      expected(variants)
    );
  });

  it.each([
    { type: "object", required: ["id"] },
    { type: "array", minItems: 1 },
    { type: "number", minimum: 1 },
  ])(
    "retains ambiguity when only some $type values are excluded",
    async (not) => {
      const source = forms(profile, not.type, [not]);

      const code =
        profile.type === multipart ? "INPUT_MULTIPART" : "INPUT_BODY";

      await expect(Sta.generate({ source })).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code }],
      });
    }
  );
});

// Restrict rewrites to an assertion under not. No evaluated properties or
// items escape it, and the local reference never crosses a resource boundary.
const rewrites = gs.arrays(
  gs.sampledFrom(["allOf", "anyOf", "oneOf", "double", "if", "metadata"]),
  { minSize: 1, maxSize: 4 }
);

function rewrite(schema: Raw, op: string): Raw {
  switch (op) {
    case "double": {
      return { not: { not: schema } };
    }

    case "if": {
      return { if: false, else: schema };
    }

    case "metadata": {
      return { ...schema, examples: [], description: "Nested guard" };
    }

    default: {
      return { [op]: [schema, op === "allOf"] };
    }
  }
}

describe("Form field equivalence", () => {
  it.each(schemaVersions)(
    "projects the complement of every unconstrained guard to never in %s",
    async (openapi) => {
      const guards = [
        {},
        { description: "Any value" },
        { allOf: [{ title: "All" }] },
        { oneOf: [{}] },
        { anyOf: [true] },
        { not: { not: { $comment: "Any" } } },
        { if: { type: "number" }, else: true },
        { $ref: "#/components/schemas/AnyValue" },
      ];

      const schemas = {
        AnyValue: { description: "Unconstrained" },
        Remaining: { not: { required: ["id"] } },
        ...Object.fromEntries(
          guards.map((not, i) => [`Impossible${i}`, { not }])
        ),
      };

      const result = await pets({ source: schemaDocument(openapi, schemas) });

      const client = await compileConsumer(
        result,
        `
       const witness: api.Remaining = {};
       export const partial = api.RemainingSchema.safeParse(witness).success;
       const instances = ${JSON.stringify([...others, ...samples])};
       export const impossible: boolean[] = [];
       ${guards
         .map(
           (_, i) => `
         type Impossible${i} = Assert<Equal<api.Impossible${i}, never>>;
         impossible.push(instances.some(v => api.Impossible${i}Schema.safeParse(v).success));
       `
         )
         .join("\n")}
    `
      );

      const { partial, impossible } = await vi.importActual<{
        partial: boolean;
        impossible: boolean[];
      }>(pathToFileURL(client).href);

      expect(partial).toBeTruthy();
      expect(impossible).toStrictEqual(guards.map(() => false));
    }
  );

  it(
    "composes assertion-preserving rewrites without changing a form field",
    { timeout: 60_000 },
    async () => {
      await new Hegel(async (tc) => {
        const excluded = tc.draw(
          gs.sampledFrom(["number", "array", "object", "boolean"])
        );

        let guard: Raw = tc.draw(gs.booleans())
          ? { $ref: "#/components/schemas/Guard" }
          : { type: excluded, minLength: 3 };

        for (const op of tc.draw(rewrites)) {
          guard = rewrite(guard, op);
        }

        const profile = tc.draw(gs.sampledFrom(profiles));
        await expect(
          exercise(profile, excluded, [guard])
        ).resolves.toStrictEqual(expected([guard]));
      })
        .settings({ testCases: 12, seed: 1879 })
        .databaseKey("sta.representation-equivalence")
        .run();
    }
  );
});
