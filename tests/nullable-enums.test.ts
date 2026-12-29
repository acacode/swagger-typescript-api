import { describe, expect, test } from "vitest";
import { generateApi } from "../src/index.js";

const enumStyles = ["enum", "union", "const", "const-enum"] as const;

function nullableEnumSpec() {
  return {
    openapi: "3.1.0",
    info: { title: "Nullable enums", version: "1" },
    paths: {
      "/colour": {
        get: {
          operationId: "getColour",
          parameters: [
            {
              name: "colour",
              in: "query",
              schema: { $ref: "#/components/schemas/Colour" },
            },
          ],
          responses: {
            "200": {
              description: "A colour",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Colour" },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Thing: {
          type: "object",
          properties: {
            colour: { $ref: "#/components/schemas/Colour" },
            colours: {
              type: "array",
              items: { $ref: "#/components/schemas/Colour" },
            },
            status: {
              type: ["string", "null"],
              enum: ["active", "pending", null],
            },
            level: { type: ["null", "integer"], enum: [1, null, 2] },
          },
        },
        Colour: {
          type: ["string", "null"],
          enum: ["red", null, "green"],
          "x-enumNames": ["Red", "Absent", "Green"],
          "x-enumDescriptions": ["Red colour", "No colour", "Green colour"],
        },
      },
    },
  };
}

describe.each(enumStyles)("nullable enums with %s style", (enumStyle) => {
  test.each([false, true])(
    "preserves null in properties and references with extractEnums=%s",
    async (extractEnums) => {
      const { files } = await generateApi({
        spec: nullableEnumSpec(),
        silent: true,
        enumStyle,
        extractEnums,
      });
      const content = files[0]?.fileContent ?? "";
      const nullable = enumStyle === "union" ? "" : " | null";

      expect(content).toContain(`colour?: Colour${nullable};`);
      expect(content).toContain(
        enumStyle === "union"
          ? "colours?: Colour[];"
          : "colours?: (Colour | null)[];",
      );
      expect(content).toContain(`this.request<Colour${nullable}, any>`);
      if (extractEnums) {
        expect(content).toContain(`status?: ThingStatusEnum${nullable};`);
        expect(content).toContain(`level?: ThingLevelEnum${nullable};`);
        if (enumStyle === "union") {
          expect(content).toContain(
            'export type ThingStatusEnum = "active" | "pending" | null;',
          );
          expect(content).toContain(
            "export type ThingLevelEnum = 1 | 2 | null;",
          );
        }
      } else {
        expect(content).toContain('status?: "active" | "pending" | null;');
        expect(content).toContain("level?: 1 | 2 | null;");
      }
      if (enumStyle === "union") {
        expect(content).toContain(
          'export type Colour = "red" | "green" | null;',
        );
      } else if (enumStyle === "const") {
        expect(content).toContain('Red: "red"');
        expect(content).toContain('Green: "green"');
      } else {
        expect(content).toContain('/** Red colour */\n  Red = "red"');
        expect(content).toContain('/** Green colour */\n  Green = "green"');
      }
      expect(content).not.toContain("Absent");
      const contracts = content.split("export class HttpClient", 1)[0];
      expect(contracts).not.toMatch(/\b\w+\s*[=:]\s*null[,\n]/);
    },
  );
});

test("keeps enum names as values aligned when null has a name", async () => {
  const { files } = await generateApi({
    spec: nullableEnumSpec(),
    silent: true,
    generateClient: false,
    enumNamesAsValues: true,
  });

  expect(files[0]?.fileContent).toContain('/** Red colour */\n  Red = "Red"');
  expect(files[0]?.fileContent).toContain(
    '/** Green colour */\n  Green = "Green"',
  );
  expect(files[0]?.fileContent).not.toContain("Absent");
});

test("preserves metadata supplied only for non-null enum members", async () => {
  const spec = nullableEnumSpec();
  spec.components.schemas.Colour["x-enumNames"] = ["Red", "Green"];
  spec.components.schemas.Colour["x-enumDescriptions"] = [
    "Red colour",
    "Green colour",
  ];
  const { files } = await generateApi({
    spec,
    silent: true,
    generateClient: false,
  });

  expect(files[0]?.fileContent).toContain('/** Red colour */\n  Red = "red"');
  expect(files[0]?.fileContent).toContain(
    '/** Green colour */\n  Green = "green"',
  );
});

test.each([
  {
    name: "untyped",
    schema: { enum: [null, "red"] },
    expected: '"red" | null',
  },
  {
    name: "null within a string value",
    schema: { type: ["string", "null"], enum: ["some null value", null] },
    expected: '"some null value" | null',
  },
  {
    name: "type allows null but enum does not",
    schema: { type: ["string", "null"], enum: ["red"] },
    expected: '"red"',
  },
  {
    name: "enum allows null but type does not",
    schema: { type: "string", enum: ["red", null] },
    expected: '"red"',
  },
  {
    name: "legacy nullable flag with a non-null enum",
    schema: { type: ["string", "null"], enum: ["red"], nullable: true },
    expected: '"red"',
  },
  {
    name: "legacy x-nullable flag with a non-null type",
    schema: { type: "string", enum: ["red", null], "x-nullable": true },
    expected: '"red"',
  },
  {
    name: "nullable array values",
    schema: { type: ["array", "null"], enum: [["red"], null, ["green"]] },
    expected: '["red"] | ["green"] | null',
  },
])("respects enum constraints for $name", async ({ schema, expected }) => {
  const { files } = await generateApi({
    silent: true,
    generateClient: false,
    enumStyle: "union",
    spec: {
      openapi: "3.1.0",
      info: { title: "Enum constraints", version: "1" },
      paths: {},
      components: {
        schemas: {
          Value: schema,
          Thing: {
            type: "object",
            properties: { value: schema },
          },
        },
      },
    },
  });

  expect(files[0]?.fileContent).toContain(`export type Value = ${expected};`);
  expect(files[0]?.fileContent).toContain(`value?: ${expected};`);
});

test("preserves OpenAPI 3.0 nullable enum properties and references", async () => {
  const spec = nullableEnumSpec();
  spec.openapi = "3.0.3";
  const legacy = { type: "string", enum: ["red", "green"], nullable: true };
  const { files } = await generateApi({
    silent: true,
    spec: {
      ...spec,
      components: {
        schemas: {
          Colour: legacy,
          Thing: {
            type: "object",
            properties: {
              colour: { $ref: "#/components/schemas/Colour" },
              inline: legacy,
            },
          },
        },
      },
    },
  });

  expect(files[0]?.fileContent).toContain("colour?: Colour | null;");
  expect(files[0]?.fileContent).toContain('inline?: "red" | "green" | null;');
  expect(files[0]?.fileContent).toContain("this.request<Colour | null, any>");
});

test("keeps discriminator keys aligned after excluding null from enum members", async () => {
  const pet = { $ref: "#/components/schemas/Pet" };
  const { files } = await generateApi({
    silent: true,
    generateClient: false,
    spec: {
      openapi: "3.1.0",
      info: { title: "Pets", version: "1" },
      paths: {},
      components: {
        schemas: {
          Kind: { type: ["string", "null"], enum: [null, "dog", "cat"] },
          Pet: {
            type: "object",
            required: ["kind"],
            properties: { kind: { $ref: "#/components/schemas/Kind" } },
            discriminator: {
              propertyName: "kind",
              mapping: {
                dog: "#/components/schemas/Dog",
                cat: "#/components/schemas/Cat",
              },
            },
          },
          Dog: {
            allOf: [
              pet,
              { type: "object", properties: { bark: { type: "boolean" } } },
            ],
          },
          Cat: {
            allOf: [
              pet,
              { type: "object", properties: { meow: { type: "boolean" } } },
            ],
          },
        },
      },
    },
  });

  expect(files[0]?.fileContent).toContain("BasePetKindMapping<Kind.Dog, Dog>");
  expect(files[0]?.fileContent).toContain("BasePetKindMapping<Kind.Cat, Cat>");
});
