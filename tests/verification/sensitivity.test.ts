import { cp, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { execute } from "../e2e/process.ts";
import { fetchModes } from "../support.ts";
import { temporaryDirectory } from "../temporary.ts";

const request = "src/runtime/request.ts";
const validation = "src/runtime/validation.ts";
const response = "src/runtime/response.ts";

const resource = "src/emit/resource.ts";
const selection = "e2e/runtime-selection";
const projections = "e2e/projection-contract";
const documents = "Generated documents > replays nested.json";

function bindingFault(source: string, replacement: string, diagnostic: string) {
  return fetchModes.map(
    (mode) =>
      [
        selection,
        resource,
        source,
        replacement,
        `Generated runtime dependencies > ignores capture-free renames to octets and retains free uses (${mode})`,
        diagnostic,
      ] as const
  );
}

const contract = (media: string) =>
  `Equivalent integer schemas > agrees across types, validators and HTTP in 3.2.1 ${media}`;

const faults = [
  [
    "conformance/multipart",
    request,
    "const type = part?.contentTypes?.[0] ?? jsonMedia;",
    "const type = part?.contentTypes?.[0] ?? plainText;",
    "Multipart Encoding Objects > checks part names, filenames, bytes, media types and authorisation in both dialects",
    "AssertionError: text/plain: expected undefined to not equal undefined",
  ],
  [
    "conformance/exchange",
    request,
    'form.append(name, new Blob([json.text], { type }), "");',
    'form.append(name, new Blob([json.text], { type: plainText }), "");',
    "generated client conformance > covers every int64 exchange transition with multipart/form-data on a reused client",
    "AssertionError: expected 'text/plain' to be 'application/json'",
  ],
  [
    "conformance/publication",
    "src/api/writer.ts",
    "owned.delete(alias);",
    "void alias;",
    "publication > replays Install failure and replacement of Client with New",
    {
      path: "files",
      spec: [
        ["Client", { bytes: "New" }],
        ["Schema", { bytes: "New" }],
      ],
      seen: [
        ["Client", { bytes: "Absent" }],
        ["Schema", { bytes: "New" }],
      ],
    },
  ],
  [
    "conformance/wholequery",
    request,
    'return body || "?";',
    "return body;",
    "Whole query strings > reserves the entire query and keeps path expansion inside the segment",
    { path: "result", spec: { Sent: "Question" }, seen: { Sent: "NoQuery" } },
  ],
  [
    "conformance/indices",
    validation,
    "matched ? { data, [indices]: matched } : data",
    "matched ? { data, [indices]: true } : data",
    "OpenAPI 3.2.1 array annotations > tracks the indices retained by anyOf (reversed = false)",
    { path: "remaining", spec: [1], seen: [] },
  ],
  [
    "conformance/records",
    "src/runtime/media.ts",
    "fields = id ? { id } : {};",
    "fields = {};",
    "OpenAPI 3.2.1 sequential records > checks ordered records and termination (single-byte chunks = false)",
    {
      path: "values",
      spec: [
        { value: "Alpha", identified: true },
        { value: "Beta", identified: true },
      ],
      seen: [
        { value: "Alpha", identified: true },
        { value: "Beta", identified: false },
      ],
    },
  ],
  [
    "conformance/streams",
    response,
    "await transport;",
    "void transport;",
    "Response stream lifetime > classifies each termination of application/jsonl",
    "Transport failure reported as invalid input",
  ],
  [
    "conformance/streams",
    response,
    "returned = true;\n      cancel();",
    "returned = true;",
    "Response stream lifetime > interrupts Pending pre-3.2 event streams",
    "Return must interrupt the source",
  ],
  [
    "conformance/identity",
    "src/input/schema-resources.ts",
    'kind === "schemas" ? "$id" : identity',
    'kind === "schemas" ? "$id" : undefined',
    "OpenAPI 3.2 device authorisation > observes reference reads, original diagnostics and effective scheme metadata",
    { path: "reads", spec: ["Logical"], seen: ["Retrieved"] },
  ],
  [
    "conformance/schema-integers",
    validation,
    "new JsonNumber(value, source)",
    "new JsonNumber(value, String(value))",
    "OpenAPI 3.2.1 signed integers > decodes exact decimal tokens and sends the same integers as JSON numbers",
    'AssertionError: {"full":-9223372036854775808}',
  ],
  [
    "conformance/schema-aliases",
    "src/dialects/tags.ts",
    "if (parent === undefined) {",
    "if (parent === undefined || parent === name) {",
    "OpenAPI 3.2 tag hierarchy > checks every four-tag parent map against the alias relation",
    "A tag graph must be acyclic: expected true to be false",
  ],
  [
    "conformance/schema-scopes",
    "src/input/dynamic-graph.ts",
    "return bind(anchors.get(name) ?? target, anchors);",
    "return bind(target, anchors);",
    "OpenAPI 3.2.1 dynamic scope > inherits each outermost dynamic anchor and preserves static targets across recursion",
    '"node":["outer","middle","default","plain","base"]',
  ],
  [
    "property/literal-projections",
    "src/compiler/composition.ts",
    "rules?.roots.filter((root) => root.id !== node.id) ?? []",
    "rules?.roots.slice(0, 0) ?? []",
    "OpenAPI 3.2.1 literal projection > keeps the same integer through redundant container constraints",
    'AssertionError: {"name":"Grouped"',
  ],
  [
    "property/literal-projections",
    "src/dialects/positions.ts",
    "for (const key of [fallbackKeyword(schema), itemsKeyword(schema)])",
    'for (const key of [fallbackKeyword(schema), "items"])',
    "OpenAPI 3.2.1 literal projection > shares conversions only at the positions covered by both constraints",
    "AssertionError: SeparateArray: expected undefined to deeply equal [ 9007199254740993n ]",
  ],
  [
    projections,
    "src/compiler/containers.ts",
    'shared ?? (fallback === "unevaluatedProperties" ? "dictionary" : undefined)',
    'fallback === "unevaluatedProperties" ? "dictionary" : shared',
    "Equivalent integer schemas > keeps the shared integer type in an unevaluated dictionary inside a choice in 3.2.1",
    "TS2322 in const exact: api.Choice",
  ],
  [
    projections,
    "src/runtime/types.ts",
    ": Whole[Index] & Item;",
    ": Whole[Index];",
    contract("application/x-ndjson"),
    "TS2344 in type InDirectLiteralFirst",
  ],
  [
    projections,
    response,
    "sequenceBuffer(media.validator, media.itemValidator)",
    "sequenceBuffer(media.validator, undefined)",
    contract("application/jsonl"),
    "DirectLiteralFirst accepted an invalid response",
  ],
  [
    projections,
    request,
    'sequence === "json-seq" ? "\\u001E" : ""',
    '""',
    contract("application/json-seq"),
    "DirectLiteralFirst sent unexpected application/json-seq bytes",
  ],
  [
    projections,
    request,
    "encoded.body,\n      encoded.type,\n      disposition",
    "encoded.body,\n      plainText,\n      disposition",
    contract("multipart/mixed"),
    "DirectLiteralFirst sent unexpected multipart/mixed bytes",
  ],
  [
    "e2e/multipart32",
    "src/runtime/media.ts",
    "descriptor.prefix[index] ?? descriptor.tail",
    "descriptor.prefix[index + 1] ?? descriptor.tail",
    "OpenAPI 3.2 ordered multipart > encodes schema and media prefixes independently and preserves opaque bytes",
    "TypeError: Expected a file for request body item 0",
  ],
  [
    "e2e/sequences",
    request,
    "const retry = isBigInt(delay) ? Number(delay) : delay;",
    "const retry = delay;",
    "OpenAPI 3.2 sequential media > can send an event with the int64 retry returned by the iterator",
    "TypeError: Expected a non-negative safe integer for event retry",
  ],
  [
    "e2e/sequences",
    response,
    "count(1);",
    "count(0);",
    "OpenAPI 3.2 sequential media > counts the LF in an SSE record, including across chunks (split true)",
    "promise resolved",
  ],
  [
    "e2e/cli",
    "src/api/plugins.ts",
    '"then" in result',
    '"then" in result && Object.hasOwn(result, "then")',
    "Command line > rejects the asynchronous transform () => Object.create({ then() {} }) before writing",
    "exclude.*transformOperation.*updatePet.*synchronous",
  ],
  [
    "e2e/schema-work",
    validation,
    'inspectInput(value, "input") ? null : modelSnapshot(value)',
    "modelSnapshot(value)",
    "recursive validation work > preserves untouched graphs with int64 = false",
    "AssertionError [ERR_ASSERTION]: untouched fields were materialised",
  ],
  [
    "unit/compiler/literals",
    "src/compiler/literals.ts",
    "complete.set(node.id, result);",
    "complete.delete(node.id);",
    "Shared literal constraints > filters each candidate on the shared graph within the compiler budget",
    "Schema analysis exceeds",
  ],
  [
    "unit/compiler/literals",
    "src/compiler/limits.ts",
    "resolved.set(id, node);",
    "resolved.delete(id);",
    "Shared literal constraints > shares long alias chains without skipping sibling constraints",
    "Schema analysis exceeds",
  ],
  [
    "e2e/constraints",
    validation,
    "visited.set(value, key);",
    "visited.delete(value);",
    "generated request and response constraints > compares shared subtrees by value without expanding every path",
    "Validation exceeds the maximum number of checks.",
  ],
  [
    "e2e/any-of-integers",
    "src/runtime/integer-choices.ts",
    'assignment.set(path, "bigint");',
    "assignment.delete(path);",
    "OpenAPI 3.2.1 integer alternatives > prefers a lossless wire representation across ambiguous groups",
    "retain the original digits of b",
  ],
  [
    "e2e/schema-work",
    validation,
    "checkValidation(depth + height, 0);",
    "checkValidation(depth, 0);",
    "recursive validation work > checks the longest path through shared data in either key order",
    "AssertionError [ERR_ASSERTION]: 513 plain shared long",
  ],
  [
    "e2e/any-of-integers",
    "src/runtime/integer-choices.ts",
    "assignment.delete(path);",
    "void path;",
    "OpenAPI 3.2.1 integer alternatives > backtracks across three groups and retains an independent conversion",
    "ForwardSchema has a compatible assignment",
  ],
  [
    "e2e/schema-work",
    validation,
    "let result = data;",
    "let result = copyFields(data);",
    "recursive validation work > preserves untouched graphs with int64 = true",
    "AssertionError [ERR_ASSERTION]: unchanged graph lost identity",
  ],
  [
    "e2e/schema-work",
    validation,
    "if (deferredField(value, key))",
    "if (false)",
    "recursive validation work > compares alternatives without reading unrelated accessors or following cycles",
    "Error: unexpected read in a numeric probe",
  ],
  ...bindingFault(
    "top.has(symbol) ||",
    "top.has(symbol) || symbol.declarations[0]?.kind === ts.SyntaxKind.Parameter ||",
    "spurious dependency on octets in parameter"
  ),
  ...bindingFault(
    "await checker.getShorthandAssignmentValueSymbol(node.parent)",
    "symbols[declarations.length + index]",
    "dropped a free use of octets"
  ),
  ...bindingFault(
    "uses.get(node)?.add(node.text);",
    'uses.get(node)?.add(node.text === "octets" ? "mediaType" : node.text);',
    "dropped a free use of octets"
  ),
  [
    projections,
    validation,
    "context.issues.push(Object.assign(payload, { ...issue, path }));",
    'context.issues.push({ ...payload, code: "custom", path, message: issue.message });',
    contract("application/json"),
    "DirectLiteralFirst expected invalid_value",
  ],
  [
    projections,
    "src/compiler/composition.ts",
    "const forcedBranches = includeRequiredBranches(graph, layers);",
    "const forcedBranches = null;",
    contract("application/json"),
    "TS2344 in type InInnerLiteralFirst",
  ],
  [
    "property/literal-projections",
    validation,
    "return selected ? selected.data : value;",
    "return value;",
    "OpenAPI 3.2.1 literal projection > shares conversions only at the positions covered by both constraints",
    "AssertionError: PatternChoice: expected undefined to deeply equal { n: 9007199254740993n",
  ],
  [
    "conformance/parameters",
    "src/runtime/representations.ts",
    "T & Supplied & SuppliedFields<Supplied>",
    "T",
    "generated parameter serialisation > checks every modelled parameter at the call site in OpenAPI 3.1.2",
    'Missing TS2322 in client.wire.op181({"query":{"color":{}}});',
  ],
  [
    "conformance/cookies",
    "src/runtime/representations.ts",
    "[T[number], ...T[number][]]",
    "T[number][]",
    "Cookie delivery > preserves the order and bytes of repeated values and checks the captured projection",
    'Missing TS2322 in client.wire.required({"cookies":{"tag":[]}});',
  ],
  [
    "conformance/replies",
    "src/emit/operations.ts",
    "f.createLiteralTypeNode(f.createNumericLiteral(Number(status)))",
    "f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword)",
    "typed multipart replies > checks all response branches in OpenAPI 3.2.1",
    "TS2344 in type Ok = Assert<Equal<typeof reply.status, 200>>",
  ],
  [
    "conformance/streams",
    "src/emit/operations.ts",
    'f.createTypeReferenceNode("AsyncIterable", [element])',
    "f.createArrayTypeNode(element)",
    "Response stream lifetime > classifies each termination of application/jsonl",
    "TS2344 in type Delivery = Assert<Equal<Data<typeof reply>, AsyncIterable<Item>>>",
  ],
  [
    "conformance/binary",
    "src/compiler/emit.ts",
    'f.createTypeReferenceNode("Blob")',
    "f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)",
    "OpenAPI raw binary maxLength > bounds every request and response value in 3.2.1",
    "Missing TS2322 in client.files.op0({body: text});",
  ],
  [
    "conformance/hints",
    "src/compiler/emit.ts",
    "never: ts.SyntaxKind.NeverKeyword",
    "never: ts.SyntaxKind.UnknownKeyword",
    "OpenAPI 3.2 discriminator hints > resolves directional names independently of union validation",
    "Missing TS2322 in client.payments.pay({body});",
  ],
  [
    "conformance/collections",
    "src/emit/operations.ts",
    "literal(encoding),",
    'literal(parameter.itemStyles?.length ? "flat" : encoding),',
    "Swagger 2.0 collectionFormat > covers every Parameter and Items combination on the wire",
    "Type 'string[]' is not assignable to type 'never'",
  ],
  [
    "e2e/representations",
    "src/runtime/representations.ts",
    "T extends readonly unknown[] ? NonEmptyItems<T> : T",
    "T",
    "Fetch representation types > keeps empty lists only where the form codec can send them in 3.2.1",
    "Missing TS2322 in items.upload({body: {ids: []}});",
  ],
  [
    "conformance/multipart",
    "src/emit/operations.ts",
    'return part.kind === "json" ? null : "part";',
    "return null;",
    "Multipart Encoding Objects > checks part names, filenames, bytes, media types and authorisation in both dialects",
    'Missing TS2322 in client.wire.op17({body: {"colour+": null}});',
  ],
  [
    "conformance/branches",
    "src/compiler/emit.ts",
    "for (const name of conditionalNames)",
    "for (const name of [])",
    "Multipart defaults in 3.2.1 > observes evaluated properties, fallbacks and the order of repeated parts",
    'TS2353 in client.wire.op0({body: {["flag"]: true, ["x"]: [1, 2]}})',
  ],
  [
    "e2e/representations",
    "src/runtime/representations.ts",
    '[Key in keyof T]: Style extends "style"',
    '[Key in keyof T]: Key extends "0" ? unknown : Style extends "style"',
    "Fetch representation types > keeps the original models and specialises named parameters by encoding",
    'Missing TS2322 in items.tuple({query:{q:[1,"x"]}});',
  ],
  [
    "property/representation-equivalence",
    "src/dialects/predicate.ts",
    "object: objectKeywords,",
    'object: [...objectKeywords, "description"],',
    "3.2.1 multipart/form-data > preserves the field contract, validator and codecs under equivalent exclusions",
    "INPUT_MULTIPART",
  ],
  [
    "unit/compiler/kinds",
    "src/dialects/predicate.ts",
    "pending.push(dependent);",
    "void dependent;",
    "Abstract JSON kinds > propagates decisive results through back edges in either visit order",
    "Verdict for Alias",
  ],
  [
    "unit/compiler/invariants",
    "src/runtime/types.ts",
    '{ in: "path"; required: true }',
    '{ in: "path"; required: boolean }',
    "Internal compiler contracts > rejects contradictory descriptors even through intermediate types",
    "Missing TS2344 in type OptionalPath",
  ],
  [
    "unit/compiler/schemas",
    "src/compiler/containers.ts",
    "declared.difference(excluded)",
    "declared",
    "Schema types > projects conditional names across references and allOf in each direction",
    'Missing TS2322 in const request: api.DirectInput = {flag: true, id: "hidden"};',
  ],
  [
    "unit/compiler/schemas",
    "src/compiler/composition.ts",
    "return sharedConditions(conjuncts(graph, node));",
    "return [];",
    "Schema types > projects conditional names across references and allOf in each direction",
    'TS2353 in const dependent: api.Dependent = {flag: false, reason: "ok"};',
  ],
  [
    "e2e/named-encodings",
    "src/emit/operations.ts",
    "return formStyle(encoding.item, supplied, true);",
    "return null;",
    "OpenAPI 3.2 encoding by name > encodes rows and objects as one styled value per item",
    "Missing TS2322 in client.wire.op0({body: {rows: [[]]}});",
  ],
  [
    "property/integer-choices",
    "src/compiler/emit.ts",
    "f.createKeywordTypeNode(keywords[expr])",
    'expr === "int64" ? f.createUnionTypeNode([f.createKeywordTypeNode(keywords.number), f.createKeywordTypeNode(keywords.int64)]) : f.createKeywordTypeNode(keywords[expr])',
    "Integer representations > accepts the unique representation and rejects each single-field swap",
    "Missing TS2322 in const rejectedPairXaWithaXb_a:",
  ],
  [
    "e2e/representations",
    "src/runtime/representations.ts",
    "Partial<Record<ExtraKeys<T, Supplied>, never>>",
    "unknown",
    "Fetch representation types > preserves open optional fields across form and query projections",
    "Missing TS2322 in items.named({query: {q: extraName}});",
  ],
  [
    "unit/input/graph",
    "src/input/values.ts",
    "return snapshot?.[0] ?? value;",
    "return value;",
    "document references > reads a schema named constructor only once even when the map is shared",
    "to strictly equal { const: 1 }",
  ],
  [
    "unit/writer",
    "src/api/writer.ts",
    "expected && digest !== expected.digest",
    "false",
    "generated files > preserves an in-place edit even when the file size and timestamp are restored",
    "promise resolved",
  ],
  [
    "unit/runtime/fetch",
    "src/runtime/fetch.ts",
    "response = await awaitHook(pending, signal);",
    "response = await pending;",
    "Fetch client > interrupts a pending custom fetch and discards its late response",
    'promise resolved "undefined" instead of rejecting',
  ],
  [
    "e2e/events",
    response,
    "if (size > recordLimit)",
    "if (media.sequence && size > recordLimit)",
    "Generated event streams (#1819) > bounds OpenAPI 3.1 events by UTF-8 bytes and releases an oversized record",
    "promise resolved",
  ],
  [
    "property/swagger-arrays",
    "src/dialects/positions.ts",
    'graph.dialect.swagger && Array.isArray(schema["items"])',
    'graph.dialect.swagger && Array.isArray(schema["prefixItems"])',
    "Swagger 2 positional items > checks the first string and leaves later positions open",
    "AssertionError: Swagger 2 items[0] must reject [0]: expected true to be false",
  ],
  [
    "property/swagger-arrays",
    "src/compiler/emit.ts",
    "const prefix = expr.prefix[index];",
    "const prefix = expr.item;",
    "Swagger 2 positional items > checks the first string and leaves later positions open",
    "Missing TS2322 in await echo({ body: [0] });",
  ],
  [
    "property/swagger-arrays",
    "src/compiler/validators.ts",
    `z.optional(\${emit(element)})`,
    "z.optional(z.unknown())",
    "Swagger 2 positional items > checks the first string and leaves later positions open",
    "AssertionError: Swagger 2 items[0] must reject [0]: expected true to be false",
  ],
  [
    "property/collection-types",
    "src/compiler/containers.ts",
    "    prefix,\n    item,",
    '    prefix,\n    item: Array.isArray(schema["type"]) && isRecord(schema["items"]) && Array.isArray(schema["items"]["enum"]) ? "unknown" : item,',
    "OpenAPI collection types > preserves enum items in array-form types",
    'Missing TS2322 in const invalid: api.Actions = ["OTHER"];',
  ],
  [
    "property/collection-types",
    "src/compiler/containers.ts",
    "index: objectIndex(fields, index(extra, fallback), warn)",
    'index: Array.isArray(schema["type"]) && schema["type"][0] !== "object" ? "unknown" : objectIndex(fields, index(extra, fallback), warn)',
    "OpenAPI collection types > preserves dictionary values in either nullable type order",
    "Missing TS2322 in const number: api.Labels = { title: 1 };",
  ],
  [
    "property/annotations",
    "src/dialects/index.ts",
    "deprecated: deprecated === true,",
    "deprecated: deprecated !== undefined,",
    "Generated annotations > marks only deprecated methods and inputs",
    "AssertionError: @deprecated on current: expected true to be false",
  ],
  [
    "property/annotations",
    "src/compiler/literals.ts",
    '    "x-enum-descriptions",\n',
    "",
    "Generated annotations > keeps escaped descriptions on their enum constants",
    "AssertionError: JSDoc on State.On: expected '' to be 'Start *\\/ here'",
  ],
  [
    "property/annotations",
    "src/compiler/containers.ts",
    "docs: annotation(child.value),",
    'docs: isRecord(child.value) && Array.isArray(child.value["enum"]) ? "" : annotation(child.value),',
    "Generated annotations > documents Pet.status and preserves its literal values",
    "AssertionError: JSDoc on Pet.status: expected '' to be 'pet status in the store'",
  ],
  [
    "property/operation-contracts",
    "src/runtime/media.ts",
    "binaryGroup.test(mime) &&",
    'binaryGroup.test(mime) && !mime.startsWith("application/vnd.") &&',
    "Generated operation contracts > decodes Swagger XLSX success and error responses as Blob",
    "AssertionError: XLSX response at HTTP 200 was invalid",
  ],
  [
    "property/operation-contracts",
    "src/emit/operations.ts",
    "          body.required,\n          single ?",
    '          body.required && !op.parameters.some(p => p.in === "query" && !p.required),\n          single ?',
    "Generated operation contracts > keeps the request body required with an optional query",
    'Missing TS2741 in submit({ query: { mode: "fast" } });',
  ],
  [
    "property/operation-contracts",
    "src/emit/operations.ts",
    "prop(p.name, p.required, type(inline))",
    'prop(p.name.replaceAll(".", "_"), p.required, type(inline))',
    "Generated operation contracts > preserves dotted path and query names",
    'Missing TS2561 in find({ path: { truck_id: "x" } });',
  ],
  [
    "property/documents",
    "src/emit/operations.ts",
    "          body.required,\n          single ?",
    "          false,\n          single ?",
    documents,
    "TS2344 in type Body = Assert<Equal<api.Send0Input",
  ],
  [
    "property/documents",
    "src/compiler/numbers.ts",
    '["minimum", schema["exclusiveMinimum"] === true ? "gt" : "gte"]',
    '["minimum", "gt"]',
    documents,
    "AssertionError: Payload0 validation (referenced)",
  ],
  [
    "property/documents",
    "src/runtime/parameters.ts",
    "appendQuery(url, query);",
    "appendQuery(url, query.slice(0, 1));",
    documents,
    "AssertionError: send0 request URL",
  ],
  [
    "property/documents",
    "src/runtime/fetch.ts",
    "match: branch?.status ?? null",
    "match: branch ? String(status) : null",
    documents,
    "AssertionError: send0 response at HTTP 409",
  ],
  [
    "property/literal-projections",
    "src/dialects/positions.ts",
    "for (const key of [fallbackKeyword(schema), itemsKeyword(schema)])",
    'for (const key of ["additionalProperties", itemsKeyword(schema)])',
    "OpenAPI 3.2.1 literal projection > shares conversions only at the positions covered by both constraints",
    "AssertionError: OptionalObject: expected undefined to deeply equal { n: 9007199254740993n }",
  ],
  [
    "unit/compiler/schemas",
    "src/compiler/composition.ts",
    "return rules.keys.conditions;",
    "return [];",
    "Schema types > projects conditional names across references and allOf in each direction",
    'TS2353 in const viaRef: api.SplitDependent = {flag: false, reason: "ok"};',
  ],
] as const;

const assertion = z.object({
  fullName: z.string(),
  status: z.string(),
  failureMessages: z.array(z.string()),
});

const report = z.object({
  testResults: z.tuple([z.object({ assertionResults: z.array(assertion) })]),
});

async function workspace() {
  const cwd = await temporaryDirectory();

  for (const path of [
    "package.json",
    "src",
    "spec",
    "tests/conformance",
    "tests/consumer.ts",
    "tests/diagnostics.ts",
    "tests/e2e",
    "tests/http.ts",
    "tests/property",
    "tests/schema.ts",
    "tests/spec/binary-produces/schema.json",
    "tests/spec/enumNamesAsValues/inline-schema.json",
    "tests/support.ts",
    "tests/temporary.ts",
    "tests/unit/compiler",
    "tests/unit/input/graph.test.ts",
    "tests/unit/input/helpers.ts",
    "tests/unit/runtime/fetch.test.ts",
    "tests/unit/writer.test.ts",
    "vendor/json-schema",
    "vendor/openapi",
    "verification/schema",
  ]) {
    await cp(path, join(cwd, path), { recursive: true, dereference: true });
  }

  await symlink(resolve("node_modules"), join(cwd, "node_modules"), "junction");

  return cwd;
}

const difference = z.object({
  path: z.string(),
  spec: z.unknown(),
  seen: z.unknown(),
});

const divergence = z.object({
  kind: z.literal("diverges"),
  misses: z.tuple([
    z.object({
      why: z.object({
        kind: z.literal("differs"),
        differences: z.array(difference),
      }),
    }),
  ]),
});

async function checkDifference(
  file: string,
  expected: z.infer<typeof difference>
) {
  const json = await readFile(file, "utf-8");

  const {
    misses: [{ why }],
  } = divergence.parse(JSON.parse(json));

  expect(
    why.differences.find(({ path }) => path === expected.path)
  ).toMatchObject(expected);
}

type Diagnostic = (typeof faults)[number][5];

async function checkReport(
  file: string,
  title: string,
  expectedStatus: "passed" | "failed"
) {
  const json = await readFile(file, "utf-8");
  const [suite] = report.parse(JSON.parse(json)).testResults;

  const selected = suite.assertionResults.filter(
    (result) => result.status !== "skipped"
  );

  expect(
    selected.map(({ fullName, status }) => ({ fullName, status }))
  ).toStrictEqual([
    {
      fullName: title.replace(" > ", " "),
      status: expectedStatus,
    },
  ]);

  return selected[0]?.failureMessages.join("\n");
}

// Match the sole selected assertion in Vitest's report. A failed worker or
// an unrelated console message cannot serve as evidence for a mutation.
async function replay(
  cwd: string,
  observer: string,
  title: string,
  stage: string,
  diagnostic?: Diagnostic
) {
  const file = join(cwd, `${stage}.json`);
  const mismatch = join(cwd, `${stage}.divergence.json`);

  const env = {
    ...process.env,
    FORCE_COLOR: "0",
    STA_LEAN: "1",
    STA_SPOCK_FAILURE: mismatch,
    STA_JSONSCHEMA_RS: "0",
  };

  const args = [
    "run",
    "--dir=tests",
    `tests/${observer}.test.ts`,
    "-t",
    `^${title.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`,
    "--no-cache",
    "--no-fsModuleCache",
    "--no-color",
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${file}`,
  ];

  const run = execute("vitest", args, { cwd, env });

  if (diagnostic === undefined) {
    await run;
    await checkReport(file, title, "passed");

    return;
  }

  await expect(run).rejects.toMatchObject({ code: 1 });
  const messages = await checkReport(file, title, "failed");

  const delta = z.safeParse(difference, diagnostic);

  if (delta.success) {
    await checkDifference(mismatch, delta.data);

    return;
  }

  expect(messages).toContain(z.parse(z.string(), diagnostic));
}

async function exercise(
  observer: string,
  path: string,
  source: string,
  replacement: string,
  title: string,
  diagnostic?: Diagnostic
) {
  const cwd = await workspace();
  const file = join(cwd, path);
  const original = await readFile(file, "utf-8");

  expect(original.split(source)).toHaveLength(2);
  await replay(cwd, observer, title, "before");
  await writeFile(
    file,
    original.replace(source, () => replacement)
  );
  await replay(cwd, observer, title, "after", diagnostic);
}

const enabled = process.env["STA_SENSITIVITY"] === "1";

describe.runIf(enabled)("Implementation sensitivity", () => {
  it.each(faults)(
    "%s detects implementation fault %#",
    { timeout: 60_000 },
    exercise
  );

  it(
    "preserves strict clients after a local runtime rename",
    { timeout: 60_000 },
    async () => {
      const local = `const bytes = await response.arrayBuffer();
  let text: string;
  let data: unknown;

  try {
    text = new TextDecoder(charset, { fatal: true }).decode(bytes);`;

      expect(local.match(/\bbytes\b/gu)).toHaveLength(2);
      await exercise(
        selection,
        response,
        local,
        local.replaceAll("bytes", "octets"),
        "Generated runtime dependencies > keeps both clients executable and valid in the same strict project"
      );
    }
  );
});
