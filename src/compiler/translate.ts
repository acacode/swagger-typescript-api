import { binaryProjection } from "../dialects/content.ts";
import {
  arrayBounds,
  bound,
  itemsKeyword,
  schemaLayers,
} from "../dialects/positions.ts";
import type { VirtualNode } from "../dialects/positions.ts";
import {
  constantMatch,
  evaluateSchema,
  kindAnalysis,
  legacyNullable,
  possibleType,
  scalarChecks,
  typesOf,
  valueMatches,
} from "../dialects/predicate.ts";
import {
  frozenCopy,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  list,
} from "../input/values.ts";
import type {
  ApiModel,
  Direction,
  Graph,
  Media,
  NodeRef,
  Options,
  Parameter,
  Raw,
  Report,
} from "../ir.ts";
import { mediaType } from "../runtime/media.ts";
import { evaluatedItems } from "./array-annotations.ts";
import type { Composition } from "./composition.ts";
import {
  branchScope,
  composition,
  conjuncts,
  containerHint,
  hasUntypedContainer,
  limitSelectorProducts,
  remainingItems,
  sharedScope,
  singleReference,
  unicodePattern,
} from "./composition.ts";
import { invalidPattern, withBinaryLimit, withChecks } from "./constraints.ts";
import type { TranslationContext } from "./containers.ts";
import {
  annotationGuard,
  arrayType,
  containerChecks,
  matchOnly,
  guardProjection,
  inactiveIntegers,
  remainingProperties,
  requireBranchFields,
  objectOnlyChoice,
  objectType,
  untypedNumber,
} from "./containers.ts";
import {
  discriminatorBranches,
  discriminatorHint,
  sourceName,
} from "./discriminator.ts";
import { exclusiveDomains } from "./exclusive.ts";
import { checkSchemaDepth, constraintTarget } from "./limits.ts";
import {
  finite,
  finiteChoice,
  inferredType,
  integerLiterals,
  literals,
  predicates,
  projectLiteral,
} from "./literals.ts";
import type { Wire } from "./multipart.ts";
import {
  childWire,
  filePart,
  mixedWire,
  translateMultipart,
  wireKey,
} from "./multipart.ts";
import { modelName, typeProjection } from "./names.ts";
import { mapScalar, schemaMapper } from "./scalars.ts";
import type { WireContext } from "./scalars.ts";
import { conditionTags, taggedAlternatives } from "./tagged-alternatives.ts";
import { typeProductLimit } from "./type-products.ts";
import type {
  TypeDeclaration,
  DiscriminatorHint,
  Enumeration,
  EnumMember,
  ObjectTypeExpr,
  TypeExpr,
  TypeImport,
  Member,
} from "./types.ts";
import {
  alternatives as jsonAlternatives,
  anyObject,
  arrayLengthChoices,
  arrayOrOther,
  checkedArrayBounds,
  getString,
  intersect,
  literal,
  projectedAlternatives,
  union,
  untypedArrayBounds,
} from "./types.ts";

type DeclarationRole = TypeDeclaration["role"];

interface PendingDeclaration {
  node: NodeRef;
  input?: TypeExpr;
  output?: TypeExpr;
  suggested: string;
  exact: boolean;
  role: DeclarationRole;
  wire: Wire;
}

const isEnumMember = (member: Member): member is EnumMember =>
  member.int64 !== "conditional" &&
  (isNumber(member.value) || isString(member.value));

function enumerationOf(graph: Graph, node: NodeRef): Enumeration | undefined {
  const schema = node.value;

  if (!isRecord(schema) || !Array.isArray(schema["enum"])) {
    return undefined;
  }

  if (schema["$ref"] !== undefined && !graph.dialect.jsonSchema2020) {
    return undefined;
  }

  const members = finite(graph, node) ?? [];
  const values = members.filter(({ value }) => value !== null);

  if (!values.length || !values.every(isEnumMember)) {
    return undefined;
  }

  return {
    kind: "enum",
    members: values,
    nullable: values.length !== members.length,
  };
}

const literalUnion = (
  members: Member[],
  context?: TranslationContext
): TypeExpr =>
  union(
    members.map(({ value, int64, description, label }): TypeExpr => {
      const projection = int64 ?? (context && projectLiteral(context, value));

      const result: TypeExpr = {
        value,
        ...(projection !== undefined && { int64: projection }),
        kind: "literal",
        docs: [label, description].filter(Boolean).join(" "),
      };

      return int64 === "conditional" ? matchOnly(result, result) : result;
    })
  );

const nativeJsonScalars = (wire: Wire, { plugins }: Options) =>
  wire === "json" &&
  !plugins.some(
    (plugin) => plugin.mapScalar !== undefined || plugin.mapSchema !== undefined
  );

const binaryWire = (wire: Wire) =>
  wire === "binary" || wire === "opaque" || wire === "file";

export function allowsPlainText(
  graph: Graph,
  node: NodeRef,
  literalCandidates?: Set<string>
) {
  const strings = kindAnalysis(graph, "string");
  const mixedMedia = literalCandidates === undefined;

  return (
    evaluateSchema(
      graph,
      node,
      (schema) => {
        if (mixedMedia && schema["contentEncoding"] === "binary") {
          return false;
        }

        const members = literalCandidates && literals(schema);

        if (members) {
          for (const { value } of members) {
            if (isString(value)) {
              literalCandidates.add(value);
            }
          }

          return false;
        }

        return strings.local(schema);
      },
      undefined,
      mixedMedia ? { test: strings.evaluate } : undefined
    ) !== false
  );
}

function stringOnly(graph: Graph, root: NodeRef) {
  return schemaLayers(graph, root, "allOf").some(({ schema }) => {
    const types = typesOf(schema);

    return types.length === 1 && types[0] === "string";
  });
}

function stringCondition(
  { wire, graph, node, schema }: WireContext,
  scope: "schema" | "string"
) {
  if (wire !== "mixed" || schema["if"] === undefined) {
    return null;
  }

  const strings =
    scope === "string" ||
    stringOnly(graph, node) ||
    (stringOnly(graph, graph.child(node, "then")) &&
      stringOnly(graph, graph.child(node, "else")));

  return strings
    ? kindAnalysis(graph, "string").evaluate(graph.child(node, "if"))
    : null;
}

function wireString(context: WireContext, type: TypeExpr): TypeExpr {
  const { graph, node, wire } = context;

  if (
    wire === "binary" ||
    (wire === "mixed" && !allowsPlainText(graph, node))
  ) {
    return "Blob";
  }

  const text = withChecks(type, context, "string");
  const condition = stringCondition(context, "string");

  if (condition !== null) {
    const branch = graph.child(node, condition ? "then" : "else");

    if (
      stringOnly(graph, branch) &&
      childWire(graph, wire, node, branch) === "json"
    ) {
      return text;
    }
  }

  return mixedWire(wire) ? union([text, "Blob"]) : text;
}

function binaryMaxLength({ wire, graph, schema }: WireContext) {
  // A form predicate and a JSON string can share an untyped constraint.
  // The octet check only runs when the actual value is a Blob.
  const legacy = !graph.dialect.jsonSchema2020 && schema["format"] === "binary";

  const applies =
    schema["type"] === undefined ||
    legacy ||
    binaryWire(wire) ||
    mixedWire(wire);

  return !graph.dialect.swagger && applies ? schema["maxLength"] : undefined;
}

const shouldDeclareDictionary = ({ value }: NodeRef) =>
  isRecord(value) &&
  Object.values(value).some((item) => isRecord(item) || Array.isArray(item));

function nullable(
  { graph, schema }: TranslationContext,
  result: TypeExpr,
  scope: "schema" | "local" = "schema"
): TypeExpr {
  if (!legacyNullable(graph, schema)) {
    return result;
  }

  const extension = graph.dialect.swagger || schema["x-nullable"] === true;

  const applies = extension
    ? scope === "schema"
    : scope === "local" &&
      (schema["type"] !== undefined || Array.isArray(schema["enum"]));

  return applies ? union([result, literal(null)]) : result;
}

const constraints = [
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "multipleOf",
  "maxLength",
  "minLength",
  "maxProperties",
  "minProperties",
  "patternProperties",
  "unevaluatedProperties",
  "dependentRequired",
  "dependentSchemas",
  "uniqueItems",
  "contains",
  "unevaluatedItems",
];

const conditionalConstraints = [...constraints, "if", "then", "else"];

function supportsFinite(graph: Graph, node: NodeRef, schema: Raw) {
  if (schema["enum"] !== undefined || Object.hasOwn(schema, "const")) {
    return true;
  }

  const finiteRef = isString(schema["$ref"]) && schema["type"] !== undefined;

  // An alias adds no constraints. Its target will be translated once,
  // without rescanning the remainder of every annotated reference chain.
  const exclusion =
    schema["not"] !== undefined ||
    (Array.isArray(schema["allOf"]) &&
      !singleReference(graph, schema) &&
      conjuncts(graph, node).some(
        ({ schema: layer }) => layer["not"] !== undefined
      ));

  return exclusion || finiteRef;
}

function projectedArrayLengths(
  graph: Graph,
  root: NodeRef,
  mode: "include" | "exclude" | "possible"
): TypeExpr[] | undefined {
  const starts = new Set([0, Infinity]);
  let visits = 0;
  let negations = 1;

  for (const { schema } of schemaLayers(graph, root, "predicates")) {
    const { min, max } = arrayBounds(schema);
    starts.add(min).add(max + 1);
    visits +=
      1 +
      list(schema["allOf"]).length +
      list(schema["anyOf"]).length +
      list(schema["oneOf"]).length;

    if (schema["not"] !== undefined) {
      negations += 1;
    }

    if (
      starts.size * visits * negations > typeProductLimit ||
      (max !== Infinity && !Number.isSafeInteger(max))
    ) {
      return undefined;
    }
  }

  if (mode !== "exclude" && starts.size === 2) {
    return undefined;
  }

  const arrays = kindAnalysis(graph, "array");

  return arrayLengthChoices(starts, (length) => {
    const match = evaluateSchema(
      graph,
      root,
      ({ minItems, maxItems, ...rest }) =>
        length >= bound(minItems, 0) &&
        length <= bound(maxItems, Infinity) &&
        arrays.local(rest)
    );

    if (mode === "possible") {
      return match === false;
    }

    return match === null || mode === "exclude" ? match : !match;
  });
}

function projectDomains(
  part: "unknown" | Extract<TypeExpr, { kind: "untyped" }>,
  project: (value: TypeExpr) => TypeExpr
): TypeExpr {
  const source = part === "unknown" ? arrayOrOther("unknown") : part;

  const members = jsonAlternatives(
    part === "unknown" ? { ...source, object: "unknown" } : source
  );

  const kept = members.map(project);
  const removed = members.filter((value, index) => value !== kept[index]);

  if (!removed.length) {
    return part;
  }

  // A dictionary admits object literals with own method keys. Interfaces
  // can lack that index signature, but must still exclude arrays.
  const row: TypeExpr = { kind: "object", fields: [], conditionalNames: [] };

  // Keep the untyped shape so sibling choices can intersect each kind once.
  if (
    removed.every((value) => value === source.text || value === source.number)
  ) {
    return {
      ...source,
      text: project(source.text),
      number: project(source.number),
      object: part === "unknown" ? union([anyObject, row]) : source.object,
    };
  }

  return union(kept.includes(anyObject) ? [...kept, row] : kept);
}

// Keep the original alternatives for validation. Dropping a branch from a
// oneOf before checking it would change its exclusive match count.
function projectNegation(
  { graph, native }: TranslationContext,
  excluded: NodeRef,
  type: TypeExpr,
  declarations: ReadonlyMap<string, PendingDeclaration>,
  analyses: Map<string, ReturnType<typeof kindAnalysis>>
) {
  function analysis(kind: string) {
    const result = analyses.get(kind) ?? kindAnalysis(graph, kind);
    analyses.set(kind, result);

    return result;
  }

  const arrays = analysis("array");
  const matches = arrays.evaluate(excluded);

  const limits =
    matches === null
      ? projectedArrayLengths(graph, excluded, "exclude")
      : undefined;

  const predicate = predicates(graph);
  let exact = true;
  let remaining: TypeExpr | undefined;

  function declaredKind(part: Exclude<TypeExpr, string>) {
    if (part.kind !== "ref") {
      return part.kind;
    }

    const target = declarations.get(part.id)?.node;
    const node = target && constraintTarget(graph, target);
    const schema = node?.value;

    if (
      !node ||
      !isRecord(schema) ||
      schema["$ref"] !== undefined ||
      legacyNullable(graph, schema)
    ) {
      return null;
    }

    const types = typesOf(schema);

    if (types.length || !Array.isArray(schema["allOf"])) {
      return types.length === 1 ? types[0] : null;
    }

    if (!graph.dialect.jsonSchema2020 && predicate(node)(null) !== false) {
      return null;
    }

    return conjuncts(graph, node)
      .map(({ schema: layer }) => typesOf(layer))
      .find((declared) => declared.length === 1)?.[0];
  }

  function keepKind(part: TypeExpr, kind: string): TypeExpr {
    const verdict =
      kind === "array" && limits
        ? limits.length === 0
        : analysis(kind).evaluate(excluded);

    exact &&= verdict !== null;

    return verdict === true ? "never" : part;
  }

  function keepValue(part: Exclude<TypeExpr, string>): TypeExpr {
    if (
      part.kind !== "literal" ||
      Array.isArray(part.value) ||
      isRecord(part.value)
    ) {
      exact = false;

      return part;
    }

    if (part.value === null && graph.dialect.jsonSchema2020) {
      return keepKind(part, "null");
    }

    const result = predicate(excluded)(part.value);
    exact &&= result !== null;

    return result === true ? "never" : part;
  }

  function keepScalar(part: Extract<TypeExpr, string>): TypeExpr {
    if (part === "boolean" && analysis(part).evaluate(excluded) === null) {
      const yes = keepValue({ kind: "literal", value: true });
      const no = keepValue({ kind: "literal", value: false });

      return yes === "never" || no === "never" ? union([yes, no]) : part;
    }

    return keepKind(part, part === "int64" ? "integer" : part);
  }

  function keep(part: TypeExpr): TypeExpr {
    if (native && part === "unknown") {
      remaining ??= projectDomains(part, keep);

      return remaining;
    }

    if (isString(part)) {
      return keepScalar(part);
    }

    if ("members" in part) {
      if (part.kind === "intersection") {
        return intersect(part.members.map(keep));
      }

      const kept = projectedAlternatives(part).map(keep);

      return part.kind === "union" &&
        kept.every((value, i) => value === part.members[i])
        ? part
        : union(kept);
    }

    if (part.kind === "checked" && part.constraint.kind !== "array") {
      return keep(part.projection ?? part.type);
    }

    if (native && part.kind === "untyped") {
      return projectDomains(part, keep);
    }

    const kind = declaredKind(part);

    if (kind === "array" || kind === "object") {
      return keepKind(part, kind);
    }

    if (native && (part.kind === "ref" || part.kind === "checked")) {
      return intersect([part, keep("unknown")]);
    }

    return keepValue(part);
  }

  function constrainArrays(part: TypeExpr): TypeExpr {
    if (!limits || limits.length === 0) {
      return part;
    }

    if (isString(part)) {
      return part === "unknown" ? union(limits) : part;
    }

    if (part.kind === "union") {
      return union(part.members.map(constrainArrays));
    }

    const target =
      part.kind === "ref" ? declarations.get(part.id)?.node : undefined;

    const possible = target
      ? arrays.evaluate(target) !== false
      : ["array", "checked", "intersection", "untyped"].includes(part.kind);

    return possible
      ? union(limits.map((limit) => intersect([part, limit])))
      : part;
  }

  const projection = constrainArrays(keep(type));

  return { exact, projection };
}

const uniqueBranches = (members: TypeExpr[]) => {
  const unique = new Map<string | number, TypeExpr>();

  for (const [index, member] of members.entries()) {
    const key = !isString(member) && member.kind === "ref" ? member.id : index;
    unique.set(key, member);
  }

  return [...unique.values()];
};

function untypedContainer(context: WireContext): TypeExpr {
  const { rules, schema } = context;

  if (rules?.container === "object") {
    return objectType(context);
  }

  if (rules?.container === "array") {
    return arrayType(context);
  }

  const array = [
    itemsKeyword(schema),
    "prefixItems",
    "minItems",
    "maxItems",
  ].some((key) => schema[key] !== undefined);

  return {
    kind: "untyped",
    text: wireString(context, "string"),
    number: untypedNumber(rules, (type) => withChecks(type, context, "number")),
    array: array ? arrayType(context) : "unknown",
    object:
      containerHint(schema) === "object" ? objectType(context) : "unknown",
  };
}

function declaredTypes({ schema, rules }: TranslationContext) {
  const types = typesOf(schema);

  return !types.length && schema["format"] === "int64"
    ? (rules?.selectedInteger ?? types)
    : types;
}

function numericProjection(
  { schema, rules }: TranslationContext,
  types: string[]
) {
  const integer = types.includes("integer");
  const numeric = integer || types.includes("number");

  const exact =
    numeric &&
    (rules?.int64 === true || (integer && schema["format"] === "int64"));

  const choice = rules?.integerChoice;
  const widen = numeric && choice?.canEmitBigInt === true;

  return { exact, widen };
}

function numericChoice(
  context: WireContext,
  numbers: TypeExpr[],
  wide: TypeExpr
): TypeExpr {
  if (context.rules?.integerChoice?.conditional === true) {
    const allowed = union([...numbers, wide]);

    return matchOnly(allowed, allowed);
  }

  const preferred = [...integerLiterals(context)].map(literal);

  if (preferred.length) {
    numbers.push(intersect([union(numbers), union(preferred)]));
  }

  return { kind: "anyOf", members: [...numbers, wide] };
}

function addScalar(parts: TypeExpr[], scalar: TypeExpr) {
  if (!isString(scalar) && scalar.kind === "anyOf") {
    for (const [index, part] of parts.entries()) {
      if (!isString(part) && part.kind === "anyOf") {
        const members = part.members.map((member) =>
          intersect([member, scalar])
        );

        parts[index] = { kind: "anyOf", members };

        return;
      }
    }
  }

  parts.push(scalar);
}

function untypedConstraints(context: WireContext): TypeExpr[] {
  const { wire, schema } = context;

  // OpenAPI 3.1.2 §4.4.2 measures unencoded binary data in octets.
  if (wire === "binary" && schema["contentEncoding"] === "binary") {
    return ["Blob"];
  }

  if (hasUntypedContainer(schema)) {
    // Object and array keywords do not apply to raw bytes.
    return [wire === "file" ? "Blob" : untypedContainer(context)];
  }

  const { min, max } = arrayBounds(schema);

  return [
    withChecks("unknown", context, "string"),
    withChecks("unknown", context, "number"),
    untypedArrayBounds(min, max),
  ];
}

function textRestriction(graph: Graph, node: NodeRef, omitNull: boolean) {
  let declaresNull = false;
  let structured = false;

  // Inspect top-level alternatives only. Nested properties belong to the
  // model and may still be used in full by a JSON representation.
  for (const { schema } of schemaLayers(graph, node, "declarations")) {
    const kinds = inferredType(schema);
    const values = literals(schema) ?? [];

    const declares = (type: string) =>
      kinds.includes(type) ||
      values.some(({ value }) => valueMatches(value, type));

    structured ||= declares("object") || declares("array");
    declaresNull ||=
      !omitNull && (legacyNullable(graph, schema) || declares("null"));
  }

  if (
    structured &&
    (possibleType(graph, node, "object") || possibleType(graph, node, "array"))
  ) {
    return "structured";
  }

  return declaresNull &&
    (graph.dialect.version === "3.0" || possibleType(graph, node, "null"))
    ? "null"
    : undefined;
}

function allowBigIntFromSibling(scope: Composition | undefined) {
  if (!scope?.integerChoice || scope.integerChoice.conditional) {
    return scope;
  }

  return {
    ...scope,
    integerChoice: { ...scope.integerChoice, conditional: true },
  };
}

function compose(
  context: TranslationContext,
  base: boolean,
  integer?: (scope: Composition | undefined) => TypeExpr,
  finiteDomain = false,
  native = false
) {
  const { graph, node, schema, translate, warn } = context;
  const parts: TypeExpr[] = [];
  const tagged = taggedAlternatives(context);

  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    if (!Array.isArray(schema[key]) || (base && key !== "allOf")) {
      continue;
    }

    const scopes = list(schema[key]).map((_, index) => {
      const branch = graph.child(node, key, index);

      const scope =
        key === "allOf" ? undefined : branchScope(context, branch, key);

      return { branch, scope };
    });

    const anyBranchConvertsToBigInt = scopes.some(
      ({ scope }) => scope?.int64 === true
    );

    const distribute = integer !== undefined && anyBranchConvertsToBigInt;

    const branches = scopes.map(({ branch, scope: inherited }, index) => {
      const scope = anyBranchConvertsToBigInt
        ? allowBigIntFromSibling(inherited)
        : inherited;

      const type = translate(
        branch,
        `${modelName(key)}${index}`,
        key === "allOf" ? key : scope
      );

      const member =
        distribute && possibleType(graph, branch, "number")
          ? intersect([type, integer(scope)])
          : type;

      return tagged && key !== "allOf" ? tagged(branch, member) : member;
    });

    // Repeated references change the match count only for exclusive unions.
    const members = key === "oneOf" ? branches : uniqueBranches(branches);

    if (key === "allOf") {
      parts.push(intersect(members));
    } else if (members.length < 2) {
      parts.push(members[0] ?? "never");
    } else if (key === "oneOf" && !finiteDomain) {
      warn(
        "TypeScript cannot always enforce exactly one matching branch of oneOf."
      );

      const domains =
        native && !tagged ? exclusiveDomains(context, scopes) : undefined;

      parts.push({ kind: key, members, ...(domains && { domains }) });
    } else {
      parts.push({ kind: key, members });
    }
  }

  return parts;
}

function projectCondition(context: WireContext, predicate: NodeRef) {
  const directional = context.rules?.keys?.directional;

  return (
    directional?.project === true ||
    (directional?.object === false &&
      directional.alternatives
        .values()
        .some((arms) => arms.some((arm) => arm.condition?.id === predicate.id)))
  );
}

function selectedArray(
  { graph, node }: WireContext,
  positive: TypeExpr,
  alternative: TypeExpr
): TypeExpr | undefined {
  const arrays = kindAnalysis(graph, "array");
  const predicate = graph.child(node, "if");
  const match = arrays.evaluate(predicate);

  if (match === null) {
    return undefined;
  }

  const other = match ? alternative : positive;

  if (typeProjection(other) !== "unknown" || checkedArrayBounds(other)) {
    return undefined;
  }

  const branch = graph.child(node, match ? "then" : "else");

  const declaresItems = conjuncts(graph, branch).some(
    ({ schema }) =>
      schema["items"] !== undefined || schema["prefixItems"] !== undefined
  );

  if (!declaresItems) {
    return undefined;
  }

  const selected = typeProjection(match ? positive : alternative);
  const implicit = !isString(selected) && selected.kind === "untyped";
  const array = implicit ? selected.array : selected;
  const all = arrayOrOther(arrays.evaluate(branch) === false ? "never" : array);

  if (implicit && selected.object === "unknown") {
    return all;
  }

  const kinds: [string, TypeExpr][] = [
    ["boolean", "boolean"],
    ["null", literal(null)],
    ["string", all.text],
    ["number", all.number],
    ["object", all.object],
  ];

  const otherKinds = kinds.filter(
    ([kind]) => kindAnalysis(graph, kind).evaluate(predicate) !== match
  );

  return otherKinds.length === kinds.length
    ? all
    : union([selected, ...otherKinds.map(([, type]) => type)]);
}

function conditionalProjection(
  context: WireContext,
  test: TypeExpr,
  consequent: TypeExpr,
  fallback: TypeExpr,
  selection: ReturnType<typeof guardProjection>
) {
  const { graph, node, schema } = context;

  function projectedArm(arm: TypeExpr, key: string) {
    if (isString(arm) || arm.kind !== "ref") {
      return arm;
    }

    const target = constraintTarget(graph, graph.child(node, key));

    if (!isRecord(target.value)) {
      return target.value === true ? "unknown" : arm;
    }

    const { minItems, maxItems, ...rest } = target.value;

    const value = Object.fromEntries(
      Object.entries(rest).filter(([name]) => !scalarChecks.includes(name))
    );

    return constantMatch(graph, { ...target, value }) === true
      ? untypedArrayBounds(bound(minItems, 0), bound(maxItems, Infinity))
      : arm;
  }

  const positive = projectedArm(consequent, "then");
  const alternative = projectedArm(fallback, "else");
  const untypedThen = typeProjection(positive) === "unknown";
  const untypedElse = typeProjection(alternative) === "unknown";

  const guard =
    (!untypedThen && !untypedElse) ||
    context.rules?.keys?.directional?.project === true
      ? annotationGuard(context, selection, test)
      : selection;

  // Field presence partitions objects only when the outcomes distinguish
  // their shapes. Non-objects satisfy an untyped required guard.
  if (guard && (guard !== selection || !(untypedThen && untypedElse))) {
    return union([
      intersect([guard.positive, positive]),
      intersect([guard.negative, alternative]),
    ]);
  }

  if (untypedThen || untypedElse) {
    const value = Object.fromEntries(
      Object.entries(schema).filter(([key]) =>
        ["if", "then", "else"].includes(key)
      )
    );

    const mode = [positive, alternative].some(
      (arm) => typeProjection(arm) === "unknown" && !checkedArrayBounds(arm)
    )
      ? "possible"
      : "include";

    const selected =
      mode === "possible"
        ? selectedArray(context, positive, alternative)
        : undefined;

    if (selected !== undefined) {
      return selected;
    }

    const lengths = projectedArrayLengths(graph, { ...node, value }, mode);

    if (lengths && lengths.length > 0) {
      return union(lengths);
    }

    if (mode === "possible") {
      return "unknown";
    }
  }

  return union([positive, alternative]);
}

// Projected fields already combine all their matching patterns. Dropping
// the index is safe only if no other permitted name needs those checks.
function coversPatterns({ fields, patterns }: ObjectTypeExpr, properties: Raw) {
  if (!patterns) {
    return true;
  }

  const names = Object.keys(properties);

  if (names.length * patterns.length > typeProductLimit) {
    return false;
  }

  const projected = new Set(fields.map(({ name }) => name));
  const others = names.filter((name) => !projected.has(name));

  return patterns.every(({ source }) => {
    const pattern = isString(source) ? unicodePattern(source) : null;

    return pattern !== null && !others.some((name) => pattern.test(name));
  });
}

// A bare required branch can carry an implicit string index. The enclosing
// object already fixes the permitted names, so project just its fields.
function closedArm(arm: TypeExpr, properties: Raw): TypeExpr | undefined {
  const type = typeProjection(arm);

  if (type === "unknown" || type === "never") {
    return type;
  }

  const body =
    !isString(type) && type.kind === "untyped"
      ? typeProjection(type.object)
      : type;

  if (isString(body) || body.kind !== "object" || !body.fields.length) {
    return undefined;
  }

  if (body.conditionalNames !== undefined || body.guard) {
    return undefined;
  }

  if (body.index !== undefined && body.index !== "unknown") {
    return undefined;
  }

  const { fields } = body;

  const excluded = fields.filter(
    ({ name }) => !Object.hasOwn(properties, name)
  );

  if (excluded.length) {
    return excluded.some(({ required }) => required) ? "never" : undefined;
  }

  return coversPatterns(body, properties)
    ? { kind: "object", fields }
    : undefined;
}

function closedSelection(
  context: WireContext,
  predicate: NodeRef,
  consequent: TypeExpr,
  fallback: TypeExpr
) {
  const { schema, rules } = context;
  const { properties } = schema;

  if (
    schema["type"] !== "object" ||
    schema["additionalProperties"] !== false ||
    !isRecord(properties)
  ) {
    return null;
  }

  const otherBounds = ["propertyNames", "patternProperties", "allOf", "$ref"];

  if (
    otherBounds.some((key) => schema[key] !== undefined) ||
    rules?.roots.length !== 1 ||
    rules.keys?.directional?.parent !== undefined
  ) {
    return null;
  }

  const positive = closedArm(consequent, properties);
  const alternative = closedArm(fallback, properties);

  if (positive === undefined || alternative === undefined) {
    return null;
  }

  const selection = conditionTags(context, predicate, properties);

  return selection ? { selection, positive, alternative } : null;
}

function conditional(context: WireContext): TypeExpr {
  const { schema, graph, node } = context;
  const guard = schema["if"];

  if (guard === undefined) {
    return "unknown";
  }

  function branch(keyword: string) {
    const child = graph.child(node, keyword);

    return context.translate(
      child,
      modelName(keyword),
      branchScope(context, child, keyword)
    );
  }

  const directional = context.rules?.keys?.directional;

  const requiresFields = (key: string) =>
    directional?.branches.has(graph.child(node, key).id) === true;

  const applies = (key: string) =>
    schema[key] !== undefined || requiresFields(key);

  const condition = isBoolean(guard)
    ? guard
    : stringCondition(context, "schema");

  if (condition !== null) {
    const selected = condition ? "then" : "else";

    return applies(selected) ? branch(selected) : "unknown";
  }

  const test = branch("if");
  const consequent = applies("then") ? branch("then") : undefined;

  const syntheticThen =
    schema["then"] === undefined && consequent !== undefined;

  const alternative = branch("else");
  const predicate = graph.child(node, "if");

  const direct = requiresFields("then") || requiresFields("else");

  const positive = consequent ?? "unknown";
  const project = direct || projectCondition(context, predicate);

  const narrow = project
    ? closedSelection(context, predicate, positive, alternative)
    : null;

  const projected = narrow ?? {
    positive,
    alternative,
    selection: project ? guardProjection(context, predicate) : null,
  };

  return {
    kind: "checked",
    type: "unknown",
    projection: intersect([
      conditionalProjection(
        context,
        test,
        projected.positive,
        projected.alternative,
        projected.selection
      ),
      inactiveIntegers(context.rules, predicate),
    ]),
    constraint: {
      kind: "if",
      condition: syntheticThen ? matchOnly(test) : test,
      ...(consequent !== undefined && { consequent }),
      alternative,
    },
  };
}

function excludesAll({ schema, graph, node }: TranslationContext) {
  return (
    schema["not"] !== undefined &&
    constantMatch(graph, graph.child(node, "not")) === true
  );
}

function projectItemLimit(type: TypeExpr, max: number, items?: TypeExpr) {
  const projected = typeProjection(type);

  const parts =
    !isString(projected) && projected.kind === "intersection"
      ? projected.members
      : [projected];

  // No array can win such a choice. Adding the item bound would distribute
  // every JSON kind through an already object-only intersection.
  if (parts.some(objectOnlyChoice)) {
    return type;
  }

  // Reuse the existing union of JSON kinds. A second union multiplies
  // the alternatives in each intersection that refers to this type.
  for (const [index, part] of parts.entries()) {
    if (!isString(part) && part.kind === "untyped") {
      const array = intersect([
        part.array,
        items ?? { kind: "array", min: 0, max, prefix: [], item: "unknown" },
      ]);

      return intersect(parts.with(index, { ...part, array }));
    }
  }

  return intersect([
    type,
    items === undefined ? untypedArrayBounds(0, max) : arrayOrOther(items),
  ]);
}

function wireConstraints(base: TypeExpr, context: WireContext): TypeExpr {
  const branches =
    !isString(context.wire) &&
    context.wire.kind === "form" &&
    context.direction === "input"
      ? context.wire.branches
      : undefined;

  const { schema, graph, node } = context;
  let type = remainingProperties(base, context, branches);

  if (
    graph.dialect.jsonSchema2020 &&
    schema["unevaluatedItems"] !== undefined &&
    schema["items"] === undefined &&
    itemsKeyword(schema) === "items"
  ) {
    const limit =
      context.wire === "json" && schema["unevaluatedItems"] === false
        ? evaluatedItems(context)
        : undefined;

    type = {
      kind: "checked",
      type,
      ...(limit && {
        projection: projectItemLimit(type, limit.max, limit.array),
      }),
      constraint: {
        kind: "unevaluatedItems",
        schema: context.translate(
          graph.child(node, "unevaluatedItems"),
          "RemainingItem"
        ),
      },
    };
  }

  const id = branches?.get(context.node.id);

  if (id !== undefined) {
    return { kind: "checked", type, constraint: { kind: "formBranch", id } };
  }

  return withBinaryLimit(type, binaryMaxLength(context));
}

function projectsFields(rules: Composition) {
  const projectsBranches =
    rules.objectBranches !== null || rules.arrayBranches !== undefined;

  return (
    rules.projectKeys ||
    rules.dictionaries !== undefined ||
    rules.children.size > 0 ||
    projectsBranches
  );
}

export class TypeTranslator {
  readonly imports = new Map<string, TypeImport>();
  private readonly analyses = new Map<
    string,
    ReturnType<typeof kindAnalysis>
  >();
  private readonly copy = frozenCopy();
  private readonly override: ReturnType<typeof schemaMapper>;
  readonly multipart: ReturnType<typeof translateMultipart>;
  private readonly hints = new Map<string, DiscriminatorHint | undefined>();
  private readonly branches = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingDeclaration>();
  private readonly activeProjections = new Set<string>();
  private readonly warned = new Set<string>();
  private readonly validPatterns = new Set<string>();
  private readonly model: ApiModel;
  private readonly options: Options;
  private readonly report: Report;

  constructor(model: ApiModel, options: Options, report: Report) {
    this.model = model;
    this.multipart = translateMultipart(model);
    this.options = options;
    this.override = schemaMapper(options, this.copy, this.imports);
    this.report = report;

    for (const [name, node] of model.schemas) {
      this.declareType(node, name);
    }
  }

  private declareType(
    node: NodeRef,
    name: string,
    role: DeclarationRole = "model",
    wire: Wire = "json",
    projection?: string
  ) {
    const binary = binaryWire(wire) || mixedWire(wire);

    const split = binary || (!isString(wire) && wire.projected.has(node.id));

    const suffix = split ? `:${wireKey(wire)}` : "";
    const id = projection ?? `${node.id}\0${role}${suffix}`;
    const label = binary ? "Binary" : "Multipart";
    const suggested = modelName(split ? `${name}${label}` : name);

    if (!this.pending.has(id)) {
      this.pending.set(id, {
        node,
        suggested,
        role,
        wire,
        exact:
          projection === undefined && role === "model" && suggested === name,
      });
    }

    return { kind: "ref", id } as const;
  }

  private warn(
    node: NodeRef,
    message: string,
    code = "SCHEMA_APPROXIMATION"
  ): void {
    const key = node.id + code + message;

    if (!this.warned.has(key)) {
      this.warned.add(key);
      this.report({
        message,
        code,
        severity: "warning",
        source: node.location,
      });
    }
  }

  private scalar(context: WireContext, type: string, int64 = false): TypeExpr {
    const { warn, schema } = context;

    switch (type) {
      case "null": {
        return literal(null);
      }

      case "string":
      case "file":
      case "integer":
      case "number":
      case "boolean": {
        const numeric = type === "integer" || type === "number";
        const format = int64 ? "int64" : getString(schema["format"]);

        const scalar = mapScalar(
          this.options,
          this.copy,
          this.imports,
          context,
          int64 ? "integer" : type,
          format
        );

        const wire = isString(scalar) ? scalar : scalar.wire;

        if (numeric && wire !== "Blob") {
          return withChecks(scalar, context, "number");
        }

        return wire === "string" ? wireString(context, scalar) : scalar;
      }

      default: {
        warn(`Unknown schema type "${type}" is represented by unknown.`);

        return "unknown";
      }
    }
  }

  private discriminator(node: NodeRef) {
    if (
      isRecord(node.value) &&
      node.value["discriminator"] !== undefined &&
      !this.hints.has(node.id)
    ) {
      const hint = discriminatorHint(
        this.model,
        node,
        (target) => this.declareType(target, sourceName(target)).id,
        this.report
      );

      this.hints.set(node.id, hint);
    }

    return this.hints.get(node.id);
  }

  private inheritsDiscriminatorBase(parent: NodeRef, target: NodeRef) {
    const branches =
      this.branches.get(target.id) ??
      discriminatorBranches(this.model.graph, target);

    this.branches.set(target.id, branches);

    return branches.has(parent.id);
  }

  private reference(
    node: NodeRef,
    ref: string,
    parent: NodeRef | undefined,
    wire: Wire,
    direction: Direction,
    rules: Composition | undefined,
    depth: number
  ): TypeExpr {
    const target = this.model.graph.resolve(node, ref);
    const name = sourceName(target);

    if (parent && this.inheritsDiscriminatorBase(parent, target)) {
      return this.declareType(target, `Base${name}`, "base", wire);
    }

    const model = this.declareType(target, name, "model", wire);

    if (!rules) {
      return model;
    }

    const { container } = rules;

    const specificContainer = container === "object" || container === "array";

    const onlyContainerNarrowing =
      specificContainer && !rules.int64 && !projectsFields(rules);

    if (onlyContainerNarrowing && !rules.literals) {
      if (!isRecord(target.value) || target.value["type"] !== undefined) {
        return model;
      }

      return this.declareType(
        { ...target, value: { ...target.value, type: container } },
        `${name}Projected`,
        "model",
        wire,
        `${target.id}\0${wireKey(wire)}\0${container}`
      );
    }

    // Keep the public alias above, but share projections of the same constraints.
    const resolved = constraintTarget(this.model.graph, target);
    const id = `${resolved.id}\0${wireKey(wire)}\0${rules.key}`;

    if (this.pending.get(id)?.[direction] !== undefined) {
      return { kind: "ref", id };
    }

    const projected = rules.projections.get(id);

    if (projected !== undefined) {
      return projected;
    }

    // An inline allOf can recreate the same scope with a fresh projection cache.
    if (this.activeProjections.has(id)) {
      return this.declareType(target, `${name}Projected`, "model", wire, id);
    }

    this.activeProjections.add(id);

    const type = this.translate(
      resolved,
      direction,
      modelName(name),
      wire,
      "model",
      undefined,
      rules,
      depth + 1
    );

    this.activeProjections.delete(id);

    if (rules.literals || rules.sharedTargets.has(resolved.id)) {
      this.declareType(target, `${name}Projected`, "model", wire, id);
    }

    const declaration = this.pending.get(id);

    if (declaration) {
      declaration[direction] = type;
    }

    const result: TypeExpr = declaration ? { kind: "ref", id } : type;
    rules.projections.set(id, result);

    return result;
  }

  private finiteMembers({ node, schema, graph, rules }: TranslationContext) {
    const scope = rules?.integerLiterals === true ? rules : undefined;

    const members =
      supportsFinite(graph, node, schema) || scope
        ? finite(graph, node, scope)
        : finiteChoice(graph, node, schema);

    if (
      members?.length === 0 &&
      (Array.isArray(schema["enum"]) || Object.hasOwn(schema, "const"))
    ) {
      const keyword = Array.isArray(schema["enum"]) ? "enum" : "const";

      this.warn(
        node,
        `No ${keyword} value satisfies the schema constraints. The generated type is never.`,
        "SCHEMA_NEVER"
      );
    }

    return members;
  }

  private scalarTypes(
    context: WireContext,
    types: string[],
    parent = context
  ): TypeExpr {
    const { exact, widen } = numericProjection(context, types);

    const alternatives: TypeExpr[] = [];

    if (exact) {
      alternatives.push(this.scalar(context, "integer", true));
    }

    const numbers: TypeExpr[] = widen ? [] : alternatives;

    // A scalar frame per container exceeds the Node 22 stack at the supported depth.
    for (const type of types) {
      if (type === "object") {
        alternatives.push(
          parent.wire === "opaque" ? "Blob" : objectType(parent)
        );
      } else if (type === "array") {
        alternatives.push(
          context.wire === "opaque" ? "Blob" : arrayType(context)
        );
      } else if (!exact || type !== "integer") {
        const members = ["integer", "number"].includes(type)
          ? numbers
          : alternatives;

        members.push(this.scalar(context, type));
      }
    }

    if (widen) {
      const wide = this.scalar(context, "integer", true);
      alternatives.push(numericChoice(context, numbers, wide));
    }

    return nullable(context, union(alternatives), "local");
  }

  private opaqueBody(context: WireContext, reference?: TypeExpr): TypeExpr {
    const parts = compose(context, false);
    const types = inferredType(context.schema);

    if (reference !== undefined) {
      parts.push(reference);
    }

    const onlyNull =
      context.direction === "output" &&
      types.length === 1 &&
      types[0] === "null";

    if (types.length && !onlyNull) {
      parts.push(this.scalarTypes(context, types));
    }

    return nullable(context, parts.length ? intersect(parts) : "Blob");
  }

  private body(
    context: WireContext,
    base: boolean,
    reference?: TypeExpr
  ): TypeExpr {
    const { node, schema, graph, warn } = context;

    const members = this.finiteMembers(context);
    this.warnConstraints(node, schema, members !== undefined);

    if (
      members &&
      Array.isArray(schema["allOf"]) &&
      !Array.isArray(schema["enum"])
    ) {
      return literalUnion(members);
    }

    const choice = context.rules?.integerChoice?.types;

    const parts = compose(
      context,
      base,
      choice && !members
        ? (rules) => this.scalarTypes({ ...context, rules }, choice, context)
        : undefined,
      members !== undefined,
      context.native
    );

    if (!members) {
      parts.unshift(reference ?? "unknown");
      const values = literals(schema);

      if (values) {
        parts.push(nullable(context, literalUnion(values, context), "local"));
      }

      const types = declaredTypes(context);

      if (types.length) {
        addScalar(parts, this.scalarTypes(context, types));
      } else {
        parts.push(...untypedConstraints(context));
      }
    }

    const checks = [...containerChecks(context), conditional(context)];

    if (members) {
      const resolved = literalUnion(members);

      return members.some(({ value }) => isNumber(value))
        ? resolved
        : intersect([...parts, resolved, ...checks]);
    }

    const type = nullable(
      context,
      limitSelectorProducts(context.rules, intersect([...parts, ...checks]))
    );

    if (schema["not"] === undefined || schema["not"] === false) {
      return type;
    }

    const negated = graph.child(node, "not");

    if (invalidPattern(graph, negated, this.validPatterns)) {
      warn(
        "Runtime validation skips a negated schema with an invalid pattern."
      );

      return type;
    }

    const { exact, projection } =
      context.wire === "json"
        ? projectNegation(context, negated, type, this.pending, this.analyses)
        : { exact: false, projection: type };

    if (!exact) {
      warn("This not constraint cannot be excluded from an unrestricted type.");
    }

    const excluded = context.translate(negated, "Excluded");

    return {
      kind: "checked",
      type,
      ...(projection !== type && { projection }),
      constraint: { kind: "not", schema: excluded },
    };
  }

  private warnConstraints(
    node: VirtualNode,
    schema: Raw,
    finiteValues: boolean
  ) {
    const declared = node.declaredSchema ?? schema;

    const guarded =
      !finiteValues &&
      declared["if"] !== undefined &&
      (declared["then"] !== undefined || declared["else"] !== undefined);

    const unsupported = (guarded ? conditionalConstraints : constraints).filter(
      (key) =>
        declared[key] !== undefined &&
        (declared[key] !== false ||
          key === "contains" ||
          key === "unevaluatedItems")
    );

    if (unsupported.length > 0) {
      this.warn(
        node,
        `TypeScript cannot enforce every constraint in ${unsupported.join(", ")}.`
      );
    }
  }

  checkText(site: Media | Parameter, omitNull = false) {
    const node = site.schema;

    const restriction =
      node && textRestriction(this.model.graph, node, omitNull);

    if (!node || !restriction) {
      return;
    }

    const parameter = "in" in site;
    const label = parameter ? `${site.in} parameter ${site.name}` : site.type;

    if (!parameter && site.kind === "binary") {
      const wire = binaryProjection(this.model.graph, node, "input");

      if (
        wire === "raw" ||
        (wire === "opaque" && restriction === "structured")
      ) {
        return;
      }

      const value = restriction === "null" ? "null" : "objects or arrays";

      this.warn(
        node,
        `The Fetch client cannot send ${value} as ${label}. Use a raw binary schema for bytes or a JSON media type for structured values.`,
        "INPUT_BINARY"
      );

      return;
    }

    const xml = !parameter && /[+/]xml$/u.test(mediaType(site.type));

    this.warn(
      node,
      restriction === "null"
        ? `The Fetch client cannot represent null as text for ${label}. Make the schema non-nullable or use JSON to preserve null.`
        : `The Fetch client only supports scalar text for ${label}. Use a string schema for serialised ${xml ? "XML" : "text"}.`,
      xml ? "INPUT_XML" : "INPUT_TEXT"
    );
  }

  sequence(
    node: NodeRef,
    schema: NodeRef,
    item: NodeRef,
    direction: Direction,
    hint: string,
    wire: Wire
  ): TypeExpr {
    // itemSchema applies to every position, including prefixItems. Retain its
    // original node for reference resolution and diagnostics.
    const array: VirtualNode = {
      id: `${item.id}\0sequence`,
      location: item.location,
      value: { type: "array", items: item.value ?? true },
      children: new Map([["items", item]]),
    };

    const scope = sharedScope(
      this.model.graph,
      [schema, array],
      direction,
      "sequence"
    );

    const project = (root: NodeRef, rules?: Composition) =>
      this.translate(root, direction, hint, wire, undefined, undefined, rules);

    // A single item validator cannot express different conversions by index.
    if (scope && scope.prefixLength && scope.children.size) {
      return node === item
        ? "unknown"
        : intersect([project(schema, scope), project(array, scope)]);
    }

    return project(
      node,
      node === item ? scope?.children.get(remainingItems) : scope
    );
  }

  translate(
    node: NodeRef,
    direction: Direction,
    hint: string,
    wire: Wire,
    role?: DeclarationRole,
    parent?: NodeRef,
    inheritedRules?: Composition,
    depth = 0
  ): TypeExpr {
    checkSchemaDepth(node, depth);
    const mapping = this.override(node, direction);

    if (mapping.replacement) {
      return mapping.replacement;
    }

    const schema = node.value;

    const fileWire = wire === "raw" ? "file" : filePart(wire, node);

    if (fileWire) {
      return intersect([
        "Blob",
        this.translate(
          node,
          direction,
          hint,
          fileWire,
          role,
          parent,
          inheritedRules,
          depth + 1
        ),
      ]);
    }

    const unconstrained = binaryWire(wire) ? "Blob" : "unknown";

    if (!isRecord(schema)) {
      return schema === false ? "never" : unconstrained;
    }

    const { graph } = this.model;

    const ref = schema["$ref"];
    const native = nativeJsonScalars(wire, this.options);

    const rules =
      wire === "opaque"
        ? undefined
        : composition(graph, node, schema, direction, inheritedRules, native);

    const reference = isString(ref)
      ? this.reference(node, ref, parent, wire, direction, rules, depth)
      : undefined;

    if (reference !== undefined && !graph.dialect.jsonSchema2020) {
      return legacyNullable(graph, schema)
        ? union([reference, literal(null)])
        : reference;
    }

    const context: WireContext = {
      ...mapping,
      native,
      wire,
      node,
      schema,
      graph,
      direction,
      rules,
      warn: (message) => {
        this.warn(node, message);
      },
      translate: (child, suffix, scope) => {
        const name = hint + suffix;
        const childMode = childWire(graph, wire, node, child);

        if (scope === "dictionary" && shouldDeclareDictionary(child)) {
          return this.declareType(child, name, "model", childMode);
        }

        const projection = scope === "dictionary" ? undefined : scope;

        const type = this.translate(
          child,
          direction,
          name,
          childMode,
          undefined,
          projection === "allOf" ? node : undefined,
          projection === "allOf" ? rules : projection,
          depth + 1
        );

        const required = rules?.keys?.directional?.branches.get(child.id);

        if (!required) {
          return type;
        }

        const selected =
          projection !== undefined && projection !== "allOf"
            ? projection
            : rules;

        return intersect([type, requireBranchFields(required, selected)]);
      },
    };

    if (wire === "opaque") {
      return withBinaryLimit(
        this.opaqueBody(context, reference),
        binaryMaxLength(context)
      );
    }

    this.discriminator(node);

    if (excludesAll(context)) {
      return "never";
    }

    if (
      role === undefined &&
      rules?.integerLiterals !== true &&
      enumerationOf(graph, node)
    ) {
      return this.declareType(node, `${hint}Enum`, "enum");
    }

    const result = this.body(context, role === "base", reference);

    return wireConstraints(
      result === "unknown" ? unconstrained : result,
      context
    );
  }

  declarations(): TypeDeclaration[] {
    const declarations: TypeDeclaration[] = [];

    // New external targets and extracted enums are interned while draining this queue.
    for (const [id, pending] of this.pending) {
      const { node, suggested, role, wire } = pending;

      const enumeration =
        wire === "opaque" ? undefined : enumerationOf(this.model.graph, node);

      const discriminator =
        role === "model" ? this.discriminator(node) : undefined;

      const project = (direction: Direction) =>
        pending[direction] ??
        (enumeration
          ? (this.override(node, direction).replacement ?? enumeration)
          : this.translate(node, direction, suggested, wire, role));

      declarations.push({
        ...pending,
        ...(discriminator && { discriminator }),
        id,
        output: project("output"),
        input: project("input"),
      });
    }

    return declarations;
  }
}
