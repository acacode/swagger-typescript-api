import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import type { Source } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { contents, doc, pets } from "../support.ts";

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
