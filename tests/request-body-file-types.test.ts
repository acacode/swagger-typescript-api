import { describe, expect, test } from "vitest";
import type { GenerateApiParams } from "../src/index.js";
import { generateApi } from "../src/index.js";

async function generateRequest(
  property: Record<string, unknown>,
  options: Partial<GenerateApiParams> = {},
  contentType = "application/json",
) {
  const schemaName =
    typeof property.$ref === "string"
      ? property.$ref.split("/").at(-1)
      : undefined;
  const { files } = await generateApi({
    silent: true,
    disableFormatTypeNames: true,
    ...options,
    spec: {
      openapi: "3.0.3",
      info: { title: "File types", version: "1.0.0" },
      paths: {
        "/files": {
          post: {
            operationId: "saveFile",
            requestBody: {
              content: {
                [contentType]: {
                  schema: { type: "object", properties: { file: property } },
                },
              },
            },
            responses: { "204": { description: "Saved" } },
          },
        },
      },
      components: schemaName
        ? {
            schemas: {
              [schemaName]: {
                type: "object",
                properties: { name: { type: "string" } },
              },
            },
          }
        : undefined,
    },
  });
  const content = files[0]?.fileContent;
  return {
    content,
    contentType: content?.match(/type: ContentType\.(\w+)/)?.[1],
  };
}

describe("request body file types", () => {
  test.each([
    "FileInfo",
    "FileXyz",
    "File_Info",
    "File$Info",
    "File情報",
    "File\u0301Info",
    "File\u200cInfo",
    "File\u200dInfo",
  ])("keeps %s properties as JSON", async (typeName) => {
    const result = await generateRequest({
      $ref: `#/components/schemas/${typeName}`,
    });

    expect(result.content).toContain(`file?: ${typeName};`);
    expect(result.contentType).toBe("Json");
  });

  test.each([
    { type: "string", format: "binary" },
    { type: "string", format: "file" },
    { type: "string", format: "binary", nullable: true },
    { type: "array", items: { type: "string", format: "binary" } },
    { oneOf: [{ type: "string", format: "binary" }, { type: "string" }] },
    { oneOf: [{ type: "string" }, { type: "string", format: "binary" }] },
  ])("uses form data for file properties %j", async (property) => {
    const result = await generateRequest(property);

    expect(result.contentType).toBe("FormData");
  });

  test.each([
    "FileInfo",
    "$Upload",
    "Upload.File",
    "Uint8Array<ArrayBuffer>",
    "File | Blob",
  ])("uses form data for a custom %s binary mapping", async (fileType) => {
    const result = await generateRequest(
      { type: "string", format: "binary" },
      { primitiveTypeConstructs: { string: { binary: fileType } } },
    );

    expect(result.contentType).toBe("FormData");
  });

  test.each([
    { type: "string", format: "binary", nullable: true },
    { oneOf: [{ type: "string" }, { type: "string", format: "binary" }] },
    {
      oneOf: [
        { type: "string" },
        { type: "string", format: "binary" },
        { type: "number" },
      ],
    },
  ])("recognises a custom binary union in %j", async (property) => {
    const result = await generateRequest(property, {
      primitiveTypeConstructs: { string: { binary: "Blob | Uint8Array" } },
    });

    expect(result.contentType).toBe("FormData");
  });

  test.each([
    { fileType: "$Upload", otherType: "$UploadInfo" },
    {
      fileType: "Blob | Uint8Array",
      otherType: "string | Blob | Uint8ArrayInfo",
    },
    { fileType: "Upload.File", otherType: "UploadXFile" },
    { fileType: "Upload.File", otherType: "Upload.FileInfo" },
  ])(
    "keeps $otherType distinct from $fileType",
    async ({ fileType, otherType }) => {
      const result = await generateRequest(
        { type: "string", format: "metadata" },
        {
          primitiveTypeConstructs: {
            string: { binary: fileType, metadata: otherType },
          },
        },
      );

      expect(result.contentType).toBe("Json");
    },
  );

  test.each([
    { type: "string", enum: [": File"] },
    { type: "string", enum: [": (File)"] },
    { type: "string", description: "Input type: (File)" },
    { type: "string", description: "Example: File, if supplied" },
    { type: "string", enum: ["label: File format"] },
    { type: "string", description: "Category: File info" },
  ])("keeps file mentions in %j as JSON", async (property) => {
    const result = await generateRequest(property);

    expect(result.contentType).toBe("Json");
  });

  test("preserves explicitly declared multipart requests", async () => {
    const result = await generateRequest(
      { $ref: "#/components/schemas/FileInfo" },
      {},
      "multipart/form-data",
    );

    expect(result.contentType).toBe("FormData");
  });
});
