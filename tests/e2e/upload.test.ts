import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

describe("Upload contracts", () => {
  it("keeps typed strings as text regardless of contentMediaType in OpenAPI 3.1", async () => {
    const result = await pets({
      source: { kind: "file", path: "tests/spec/contentMediaType/schema.json" },
    });

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        console.log(JSON.stringify([...(await request.formData())]));
        return Response.json({ok:true});
      }});
      await client.files.filesIngest({body:{file:"hello",plainText:"caption"}});
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual([
      ["file", "hello"],
      ["plainText", "caption"],
    ]);

    await expect(
      consumerDiagnostics(
        result,
        `
      const body:api.FilesIngestInput["body"]={file:"file",pdf:"pdf",image:"image",archive:"archive",vendorBinary:"data",plainText:"a",jsonText:"{}",xmlText:"<a/>",yamlText:"a:",formUrlEncoded:"a=b"};
      // contentMediaType does not turn a string into a file.
      const invalid:api.FilesIngestInput["body"]={/*TS2322*/file/*end*/:new Blob()};
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("projects raw file fields only at multipart uses of a shared model", async () => {
    const schema = { $ref: "#/components/schemas/Form" };

    const content = {
      "multipart/form-data": {
        schema,
        encoding: { files: { contentType: "image/*" } },
      },
      "application/json": { schema },
    };

    const source = doc({
      openapi: "3.1.0",
      components: {
        schemas: {
          Raw: {},
          Images: {
            type: "array",
            items: { $ref: "#/components/schemas/Raw" },
          },
          Caption: { type: "string" },
          Form: {
            allOf: [
              {
                type: "object",
                required: ["files"],
                properties: { files: { $ref: "#/components/schemas/Images" } },
              },
              {
                type: "object",
                properties: {
                  text: {
                    $ref: "#/components/schemas/Caption",
                    contentMediaType: "image/png",
                  },
                  legacy: { type: "string", format: "binary" },
                  metadata: {
                    type: "object",
                    properties: {
                      encoded: { type: "string", contentEncoding: "base64" },
                    },
                  },
                },
              },
            ],
          },
        },
      },
      paths: {
        "/files": {
          post: {
            operationId: "upload",
            requestBody: { required: true, content },
            responses: { "204": { description: "OK" } },
          },
        },
      },
    });

    const result = await pets({ source });

    await expect(
      consumerDiagnostics(
        result,
        `
      const multi:api.UploadInput={contentType:"multipart/form-data",body:{files:[new Blob()],text:"aGk=",legacy:"text",metadata:{encoded:"aGk="}}};
      const json:api.UploadInput={contentType:"application/json",body:{files:["aGk="],text:"aGk="}};
      // Raw MIME parts require Blob values.
      const /*TS2322*/invalid/*end*/:api.UploadInput={contentType:"multipart/form-data",body:{files:["text"]}};
      // Encoded strings in JSON parts stay strings.
      const nested:api.UploadInput={contentType:"multipart/form-data",body:{files:[new Blob()],metadata:{/*TS2322*/encoded/*end*/:new Blob()}}};
    `
      )
    ).resolves.toStrictEqual([]);

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import {createClient} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        if(request.headers.get("content-type")==="application/json"){
          console.log(JSON.stringify(await request.json()));
        } else {
          const fields=await request.formData();
          console.log(JSON.stringify(fields.getAll("files").map(file=>[file.name,file.type])));
        }
        return new Response(null,{status:204});
      }});
      const send = file => client.files.upload({contentType:"multipart/form-data",body:{files:[file]}});
      await send(new File(["png"],"photo.png",{type:"image/png"}));
      await assert.rejects(send(new Blob(["not an image"],{type:"text/plain"})),TypeError);
      await assert.rejects(send(new Blob()),TypeError);
      await client.files.upload({contentType:"application/json",body:{files:["aGk="]}});
    `
    );

    const [upload, json] = stdout.trim().split("\n");
    expect(upload).toBe(JSON.stringify([["photo.png", "image/png"]]));
    expect(json).toBe(JSON.stringify({ files: ["aGk="] }));
  });

  it("uses the Swagger collectionFormat and keeps the original filename", async () => {
    const parameters = ["csv", "ssv", "tsv", "pipes", "multi", "default"].map(
      (name) => ({
        name,
        in: "formData",
        type: "array",
        items: { type: "string" },
        ...(name !== "default" && { collectionFormat: name }),
      })
    );

    const source = doc({
      swagger: "2.0",
      info: { title: "Upload", version: "1" },
      paths: {
        "/files": {
          post: {
            operationId: "upload",
            consumes: ["multipart/form-data"],
            parameters: [
              ...parameters,
              { name: "file", in: "formData", type: "file", required: true },
            ],
            responses: { 200: { description: "OK" } },
          },
        },
      },
    });

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        const form=await request.formData();
        console.log(JSON.stringify([...form].map(([k,v])=>[k,typeof v==="string"?v:v.name])));
        return new Response();
      }});
      const list=["a+b","c d"];
      await client.files.upload({body:{csv:list,ssv:list,tsv:list,pipes:list,multi:list,default:list,file:new File(["x"],"a.txt")}});
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual([
      ["csv", "a+b,c d"],
      ["ssv", "a+b c d"],
      ["tsv", "a+b\tc d"],
      ["pipes", "a+b|c d"],
      ["multi", "a+b"],
      ["multi", "c d"],
      ["default", "a+b,c d"],
      ["file", "a.txt"],
    ]);
  });
});
