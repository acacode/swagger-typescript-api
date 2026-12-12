import { describe, expect, test } from "vitest";
import { generateApi } from "../src/index.js";

const signedValues = [-3, -2, -1, 0, 1, 2, 3, 11];
const signedMembers = [
  ["ValueNegative3", -3],
  ["ValueNegative2", -2],
  ["ValueNegative1", -1],
  ["Value0", 0],
  ["Value1", 1],
  ["Value2", 2],
  ["Value3", 3],
  ["Value11", 11],
] as const;

function enumSpec(schema: Record<string, unknown>, extractEnums = false) {
  return {
    openapi: "3.0.3",
    info: { title: "Signed enums", version: "1" },
    paths: {},
    components: {
      schemas: extractEnums
        ? { Thing: { type: "object", properties: { code: schema } } }
        : { Code: schema },
    },
  };
}

describe.each(["enum", "const", "const-enum"] as const)(
  "signed enum keys with %s style",
  (enumStyle) => {
    test.each([
      { order: "negative first", values: signedValues, extractEnums: false },
      {
        order: "positive first",
        values: [...signedValues].reverse(),
        extractEnums: false,
      },
      { order: "negative first", values: signedValues, extractEnums: true },
      {
        order: "positive first",
        values: [...signedValues].reverse(),
        extractEnums: true,
      },
    ])(
      "keeps names stable with $order and extractEnums=$extractEnums",
      async ({ values, extractEnums }) => {
        const { files } = await generateApi({
          spec: enumSpec({ type: "integer", enum: values }, extractEnums),
          silent: true,
          generateClient: false,
          enumStyle,
          extractEnums,
        });
        const content = files[0]?.fileContent ?? "";
        const separator = enumStyle === "const" ? ":" : " =";

        for (const [key, value] of signedMembers) {
          expect(content).toContain(`  ${key}${separator} ${value},`);
        }
        if (extractEnums) {
          expect(content).toContain("code?: ThingCodeEnum;");
        }
      },
    );
  },
);

test("applies enum key prefixes and suffixes to signed keys", async () => {
  const { files } = await generateApi({
    spec: enumSpec({ type: "integer", enum: [-1, 1] }),
    silent: true,
    generateClient: false,
    enumKeyPrefix: "Code",
    enumKeySuffix: "Key",
    fixInvalidEnumKeyPrefix: "Number",
  });

  expect(files[0]?.fileContent).toContain("CodeNumberNegative1Key = -1,");
  expect(files[0]?.fileContent).toContain("CodeNumber1Key = 1,");
});

test("preserves explicit enum names and their descriptions", async () => {
  const { files } = await generateApi({
    spec: enumSpec({
      type: "integer",
      enum: [-1, 1],
      "x-enumNames": ["Failure", "Success"],
      "x-enumDescriptions": ["Failed result", "Successful result"],
    }),
    silent: true,
    generateClient: false,
  });

  expect(files[0]?.fileContent).toContain(
    "/** Failed result */\n  Failure = -1,",
  );
  expect(files[0]?.fileContent).toContain(
    "/** Successful result */\n  Success = 1,",
  );
});

test("keeps the raw negative value available to the formatting hook", async () => {
  const names: [string, string | undefined][] = [];
  const { files } = await generateApi({
    spec: enumSpec({ type: "integer", enum: [-1, 1] }),
    silent: true,
    generateClient: false,
    hooks: {
      onFormatTypeName: (formattedName, rawName, type) => {
        if (type === "enum-key") {
          names.push([formattedName, rawName]);
          if (rawName === "-1") return "MinusOne";
        }
        return formattedName;
      },
    },
  });

  expect(names).toContainEqual(["ValueNegative1", "-1"]);
  expect(files[0]?.fileContent).toContain("MinusOne = -1,");
  expect(files[0]?.fileContent).toContain("Value1 = 1,");
});

test("distinguishes numeric string keys without changing their values", async () => {
  const { files } = await generateApi({
    spec: enumSpec({ type: "string", enum: ["-1", "1"] }),
    silent: true,
    generateClient: false,
  });

  expect(files[0]?.fileContent).toContain('ValueNegative1 = "-1",');
  expect(files[0]?.fileContent).toContain('Value1 = "1",');
});

test.each([
  [-1.5, -15, 1.5, 15],
  [15, 1.5, -15, -1.5],
])("preserves decimal points in keys starting with %s", async (...values) => {
  const { files } = await generateApi({
    spec: enumSpec({ type: "number", enum: values }),
    silent: true,
    generateClient: false,
  });

  expect(files[0]?.fileContent).toContain("ValueNegative1Point5 = -1.5,");
  expect(files[0]?.fileContent).toContain("ValueNegative15 = -15,");
  expect(files[0]?.fileContent).toContain("Value1Point5 = 1.5,");
  expect(files[0]?.fileContent).toContain("Value15 = 15,");
});

test("keeps minus signs in padded and exponential numeric strings", async () => {
  const { files } = await generateApi({
    spec: enumSpec({ type: "string", enum: [" -1 ", "1", "-1e-7", "-1e7"] }),
    silent: true,
    generateClient: false,
  });

  expect(files[0]?.fileContent).toContain('ValueNegative1 = " -1 ",');
  expect(files[0]?.fileContent).toContain('Value1 = "1",');
  expect(files[0]?.fileContent).toContain(
    'ValueNegative1ENegative7 = "-1e-7",',
  );
  expect(files[0]?.fileContent).toContain('ValueNegative1E7 = "-1e7",');
});

test("preserves hyphenated string keys and numeric type names", async () => {
  const spec = enumSpec({
    type: "string",
    enum: ["-experimental", "in-progress"],
  });
  const { files } = await generateApi({
    spec: {
      ...spec,
      components: {
        schemas: {
          ...spec.components.schemas,
          "-1": { type: "object", properties: { value: { type: "string" } } },
        },
      },
    },
    silent: true,
    generateClient: false,
  });

  expect(files[0]?.fileContent).toContain(
    'ValueExperimental = "-experimental",',
  );
  expect(files[0]?.fileContent).toContain('InProgress = "in-progress",');
  expect(files[0]?.fileContent).toContain("export interface Type1 {");
});

test.each([
  { typePrefix: "", model: "Type1" },
  { typePrefix: "enum-key:", model: "EnumKeyType1" },
])("separates enum keys from model $model", async ({ typePrefix, model }) => {
  const spec = enumSpec({ type: "integer", enum: [-1, 1] });
  const names: [string, string | undefined][] = [];
  const { files } = await generateApi({
    spec: {
      ...spec,
      components: {
        schemas: {
          ...spec.components.schemas,
          "-1": { type: "object", properties: { value: { type: "string" } } },
        },
      },
    },
    silent: true,
    generateClient: false,
    typePrefix,
    hooks: {
      onFormatTypeName: (formattedName, rawName, type) => {
        if (type === "enum-key") names.push([formattedName, rawName]);
        return formattedName;
      },
    },
  });

  expect(files[0]?.fileContent).toContain("ValueNegative1 = -1,");
  expect(files[0]?.fileContent).toContain("Value1 = 1,");
  expect(files[0]?.fileContent).toContain(`export interface ${model} {`);
  expect(names).toContainEqual(["ValueNegative1", "-1"]);
});
