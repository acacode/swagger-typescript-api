import { symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { ModuleKind } from "typescript/async";
import { describe, expect, it } from "vitest";

import { checkSource } from "../../diagnostics.ts";
import { temporaryDirectory } from "../../temporary.ts";

async function check(program: string) {
  const directory = await temporaryDirectory();

  await symlink(resolve("."), join(directory, "project"), "junction");
  await symlink(
    resolve("node_modules"),
    join(directory, "node_modules"),
    "junction"
  );

  return await checkSource(join(directory, "invariants.ts"), program, {
    noEmit: true,
    exactOptionalPropertyTypes: true,
    module: ModuleKind.NodeNext,
    allowImportingTsExtensions: true,
    types: ["node"],
  });
}

describe("Internal compiler contracts", () => {
  it("requires at least one standalone schema projection option", async () => {
    const issues = await check(`
      import type { SchemaProjection } from "./project/src/api/contracts.ts";

      const tag: SchemaProjection = {discriminator: "tagged"};
      const omit: SchemaProjection = {omitUndeclaredRequired: ["old"]};
      const both: SchemaProjection = {discriminator: "tagged", omitUndeclaredRequired: []};
      const /*TS2322*/empty/*end*/: SchemaProjection = {};
    `);

    expect(issues).toStrictEqual([]);
  });

  it("rejects contradictory descriptors even through intermediate types", async () => {
    const issues = await check(`
      import type { ParameterDescriptor, Part, PartSelector, RequestMedia, ResponseContent }
        from "./project/src/runtime/types.ts";
      import type { InputMedia, OutputMedia, NodeRef }
        from "./project/src/ir.ts";

      type Parameter<T extends ParameterDescriptor> = T;
      type Path = { in: "path"; name: "id"; required: true };
      type Query = { in: "query"; name: "name"; required: false };
      type ValidPath = Parameter<Path>;
      type ValidJson = Parameter<Query & {encoding: "json"}>;
      const obsolete: ParameterDescriptor = {in: "query", name: "q", required: true,
        encoding: "json", /*TS2353*/textContent/*end*/: true};
      type OptionalPath = Parameter</*TS2344*/{ in: "path"; name: "id"; required: false }/*end*/>;
      type CookiePath = Parameter</*TS2344*/Path & {cookieStyle: "cookie"}/*end*/>;
      type JsonStyle = Parameter</*TS2344*/Query & {encoding: "json"; style: "form"}/*end*/>;
      type WholeStyle = Parameter</*TS2344*/{in:"querystring"; name:"q"; required:true; content:"text"; explode:true}/*end*/>;

      type Request<T extends RequestMedia<string>> = T;
      type Match = (text: string) => boolean;
      type Reply<T extends ResponseContent<string, string, Match>> = T;
      type Text = Reply<{type: "text/plain"; textMatcher: Match}>;
      type BadMatcher = Reply</*TS2344*/{type: "text/plain"; textMatcher: string}/*end*/>;
      type Field<T extends Part> = T;
      type Selector<T extends PartSelector> = T;
      type Property = {property: "id"};
      type Pattern = {pattern: "^i"};
      type Fallback = {except: ["^i"]; names: ["id"]};
      type Selectors = Selector<Property | Pattern | Fallback>;
      type MixedSelector = Selector</*TS2344*/Property & Pattern/*end*/>;
      type MixedFallback = Selector</*TS2344*/Pattern & Fallback/*end*/>;
      type MisplacedNames = Selector</*TS2344*/Property & {names: ["id"]}/*end*/>;
      type Named = {fields: {v: {kind: "string"}}};
      type Ordered = {prefix: []};
      type Message = {type: "multipart/form-data"};
      type ValidForm = Request<Message & {form: Named}>;
      type ValidNested = Field<{kind:"multipart"; nested: Ordered}>;
      type Both = Request</*TS2344*/Message & {form: Named; ordered: Ordered}/*end*/>;
      type BothNested = Field</*TS2344*/{kind:"multipart"; nested: Named & Ordered}/*end*/>;
      type MissingNested = Field</*TS2344*/{kind:"multipart"}/*end*/>;
      type TextNested = Field</*TS2344*/{kind:"string"; nested: Named}/*end*/>;
      type MissingParser = Reply</*TS2344*/Message & {form: Named}/*end*/>;
      type SendingParser = Request</*TS2344*/Message & {form: Named & {parse:"reader"}}/*end*/>;

      type Stream = {type: "text/event-stream"; sequence: "sse"};
      type ValidStream = Reply<Stream & {itemValidator: "parse"}>;
      type ValidBatch = Reply<Stream & {complete: true; validator: "parse"}>;
      type TwoReaders = Reply</*TS2344*/Stream & {events: "json"}/*end*/>;
      type LostValidation = Reply</*TS2344*/Stream & {validator: "parse"}/*end*/>;
      type ScalarItems = Reply</*TS2344*/{type:"text/plain"; itemValidator:"parse"}/*end*/>;
      type WholeEvent = Reply</*TS2344*/{type:"text/event-stream"; events:"text"; complete:true}/*end*/>;
      type Input<T extends InputMedia> = T;
      type Output<T extends OutputMedia> = T;
      type ValueItems = Input</*TS2344*/{type:"text/plain"; kind:"value"; itemSchema:NodeRef}/*end*/>;
      type RequestEvents = Input</*TS2344*/{type:"text/event-stream";kind:"events";events:"text"}/*end*/>;
      type ResponseEncoder = Output</*TS2344*/{type:"application/x-www-form-urlencoded";kind:"urlEncodedRequest";urlEncoded:{}}/*end*/>;
    `);

    expect(issues).toStrictEqual([]);
  });

  it("requires binding before emitting any collected type", async () => {
    const issues = await check(`
        import { collectSchemas, bindSchemas, emitSchemas } from "./project/src/compiler/index.ts";
        import type { ApiModel, NodeRef, Options, Report } from "./project/src/ir.ts";
        declare const model: ApiModel, node: NodeRef, options: Options, report: Report;
        const { operations: use, schemas } = collectSchemas(model, options, report, collector => {
          collector./*TS2339*/finish/*end*/([]);
          return collector.type(node, "input", "Name");
        });
        /*TS2349*/use/*end*/();
        emitSchemas(/*TS2739*/schemas/*end*/);
        const bound = bindSchemas(schemas, []);
        bindSchemas(/*TS2739*/bound/*end*/, []);
        bound./*TS2339*/inline/*end*/(use);
        const emitted = emitSchemas(bound);
        emitted.inline(use);
        emitted./*TS2339*/type/*end*/(node, "input", "Name");
      `);

    expect(issues).toStrictEqual([]);
  });
});
