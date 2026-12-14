import { isNumber, isRecord, isString, list } from "../input/values.ts";
import type {
  ApiModel,
  Direction,
  Graph,
  NodeRef,
  Options,
  Raw,
  Report,
} from "../ir.ts";
import type { Composition } from "./composition.ts";
import { composition } from "./composition.ts";
import { invalidPattern, withChecks } from "./constraints.ts";
import type { Context } from "./containers.ts";
import { arrayType, objectType, untypedArrayBounds } from "./containers.ts";
import type { Discriminator } from "./discriminator.ts";
import { discriminator, sourceName, tagged } from "./discriminator.ts";
import {
  acceptsAll,
  finite,
  inferredType,
  legacyNullable,
  literals,
} from "./literals.ts";
import type { Wire } from "./multipart.ts";
import { childWire, legacyFileFormat, multipartModels } from "./multipart.ts";
import { modelName } from "./names.ts";
import { mapScalar } from "./scalars.ts";
import type {
  Declaration,
  Enumeration,
  EnumMember,
  Expr,
  External,
  Member,
} from "./types.ts";
import { getString, intersect, literal, union } from "./types.ts";

type Role = "model" | "base" | "enum";

interface Pending {
  node: NodeRef;
  input?: Expr;
  output?: Expr;
  suggested: string;
  exact: boolean;
  role: Role;
  wire: Wire;
}

const isEnumMember = (member: Member): member is EnumMember =>
  isNumber(member.value) || isString(member.value);

function enumerationOf(graph: Graph, node: NodeRef): Enumeration | undefined {
  const schema = node.value;

  if (!isRecord(schema) || !Array.isArray(schema["enum"])) {
    return undefined;
  }

  if (schema["$ref"] !== undefined && graph.dialect !== "3.1") {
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

const literalUnion = (members: Member[]): Expr =>
  union(
    members.map(({ value, int64, description, label }) => ({
      value,
      ...(int64 === true && { int64 }),
      kind: "literal",
      docs: [label, description].filter(Boolean).join(" "),
    }))
  );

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
  "if",
  "then",
  "else",
];

const supportsFinite = (schema: Raw): boolean => {
  const finiteRef = isString(schema["$ref"]) && schema["type"] !== undefined;

  const exclusion =
    schema["not"] !== undefined ||
    list(schema["allOf"]).some(
      (part) => isRecord(part) && part["not"] !== undefined
    );

  return (
    schema["enum"] !== undefined ||
    Object.hasOwn(schema, "const") ||
    exclusion ||
    finiteRef
  );
};

const intersectBranches = (members: Expr[]) => {
  const unique = new Map<string | number, Expr>();

  for (const [index, member] of members.entries()) {
    const key = !isString(member) && member.kind === "ref" ? member.id : index;
    unique.set(key, member);
  }

  return intersect([...unique.values()]);
};

const compose = (
  { graph, node, schema, lower, warn }: Context,
  base: boolean,
  keys = ["oneOf", "anyOf", "allOf"]
): Expr[] => {
  const parts: Expr[] = [];

  for (const key of keys) {
    if (!Array.isArray(schema[key]) || (base && key !== "allOf")) {
      continue;
    }

    const members = list(schema[key]).map((_, index) =>
      lower(
        graph.child(node, key, index),
        `${modelName(key)}${index}`,
        key === "allOf"
      )
    );

    if (key === "oneOf" && members.length > 1) {
      warn(
        "oneOf is represented by a union. TypeScript cannot enforce exclusive membership."
      );
      parts.push({ kind: "oneOf", members });
    } else {
      parts.push(key === "allOf" ? intersectBranches(members) : union(members));
    }
  }

  return parts;
};

export class Planner {
  readonly imports = new Map<string, External>();
  readonly media: ReturnType<typeof multipartModels>;
  private readonly tags = new Map<string, Discriminator>();
  private readonly pending = new Map<string, Pending>();
  private readonly warned = new Set<string>();
  private readonly model: ApiModel;
  private readonly options: Options;
  private readonly report: Report;

  constructor(model: ApiModel, options: Options, report: Report) {
    this.model = model;
    this.media = multipartModels(model);
    this.options = options;
    this.report = report;

    for (const [name, node] of model.schemas) {
      this.declare(node, name);
    }
  }

  private tagFor(node: NodeRef): Discriminator | undefined {
    const known = this.tags.get(node.id);

    if (known) {
      return known;
    }

    const tag = discriminator(this.model, node);

    if (tag) {
      this.tags.set(node.id, tag);
    }

    return tag;
  }

  private declare(
    node: NodeRef,
    name: string,
    role: Role = "model",
    wire: Wire = "json",
    projection?: string
  ): Expr {
    const split = wire !== "json" && this.media.projected.has(node.id);
    const suffix = split ? `:${wire}` : "";
    const id = projection ?? `${node.id}\0${role}${suffix}`;
    const suggested = modelName(split ? `${name}Multipart` : name);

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

    return { kind: "ref", id };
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

  private scalar(context: Context, type: string): Expr {
    const { node, direction, warn, schema } = context;

    switch (type) {
      case "object": {
        return objectType(context);
      }

      case "array": {
        return arrayType(context);
      }

      case "null": {
        return literal(null);
      }

      case "string":
      case "file":
      case "integer":
      case "number":
      case "boolean": {
        const numeric = type === "integer" || type === "number";
        const int64 = numeric && context.rules?.int64 === true;
        const format = int64 ? "int64" : getString(schema["format"]);

        const scalar = mapScalar(
          this.options.plugins,
          this.imports,
          node,
          int64 ? "integer" : type,
          format,
          direction
        );

        if (numeric) {
          return withChecks(scalar, context, "number");
        }

        return type === "string" && format !== "binary" && format !== "file"
          ? withChecks(scalar, context, "string")
          : scalar;
      }

      default: {
        warn(`Unknown schema type "${type}" is represented by unknown.`);

        return "unknown";
      }
    }
  }

  private reference(
    node: NodeRef,
    ref: string,
    parent: NodeRef | undefined,
    wire: Wire,
    direction: Direction,
    rules: Composition | undefined
  ): Expr {
    const target = this.model.graph.resolve(node, ref);
    const name = sourceName(target);

    if (parent) {
      const tag = this.tagFor(target);
      const branch = tag?.branches.get(parent.id);

      if (tag && branch) {
        const schema = this.declare(target, `Base${name}`, "base", wire);
        const type = intersect([schema, tagged(tag.property, branch.tags)]);

        return { kind: "checked", type, constraint: { kind: "wire", schema } };
      }
    }

    const model = this.declare(target, name, "model", wire);

    if (!rules) {
      return model;
    }

    const id = `${target.id}\0${wire}\0${rules.key}`;
    const projected = rules.projections.get(id);

    if (projected !== undefined) {
      return projected;
    }

    // A cycle can also cross an inline array or dictionary before its first reference.
    if (rules.projections.has(id)) {
      return this.declare(target, `${name}Projected`, "model", wire, id);
    }

    rules.projections.set(id, undefined);

    const type = this.lower(
      target,
      direction,
      modelName(name),
      wire,
      "model",
      undefined,
      rules
    );

    if (rules.sharedTargets.has(target.id)) {
      this.declare(target, `${name}Projected`, "model", wire, id);
    }

    const declaration = this.pending.get(id);

    if (declaration) {
      declaration[direction] = type;
    }

    const result: Expr = declaration ? { kind: "ref", id } : type;
    rules.projections.set(id, result);

    return result;
  }

  private finiteMembers({ node, schema, graph, rules }: Context) {
    const members =
      supportsFinite(schema) || rules?.int64 === true
        ? finite(graph, node, rules?.int64)
        : undefined;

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

  private body(
    context: Context,
    hint: string,
    base: boolean,
    wire: Wire,
    reference?: Expr
  ): Expr {
    const { node, schema, graph, warn } = context;
    const tag = base ? undefined : this.tagFor(node);

    if (tag) {
      const branches = [...tag.branches.values()].map((branch) =>
        intersect([
          this.declare(branch.node, sourceName(branch.node), "model", wire),
          tagged(tag.property, branch.tags),
        ])
      );

      const type = union(branches);
      // A discriminator narrows TypeScript, but must not change which branches match.
      const choices = compose(context, false, ["oneOf", "anyOf"]);

      const choice: Expr = choices.length
        ? {
            kind: "checked",
            type,
            constraint: { kind: "wire", schema: intersect(choices) },
          }
        : type;

      return intersect([
        reference ?? "unknown",
        this.declare(node, `Base${hint}`, "base", wire),
        choice,
      ]);
    }

    const members = this.finiteMembers(context);

    if (
      members &&
      Array.isArray(schema["allOf"]) &&
      !Array.isArray(schema["enum"])
    ) {
      return literalUnion(members);
    }

    const parts = compose(context, base);

    if (members) {
      // A string enum intersected with its own wire literals can collapse to never.
      // Resolve the finite set only here, retaining the original symbol at other uses.
      parts.push(literalUnion(members));
    } else {
      parts.unshift(reference ?? "unknown");
      const values = literals(schema);

      if (values) {
        parts.push(literalUnion(values));
      }

      const types = inferredType(schema);

      if (types.length > 0) {
        parts.push(union(types.map((type) => this.scalar(context, type))));
      }

      if (!types.length) {
        // Untyped constraints apply only to values of the corresponding JSON type.
        parts.push(
          withChecks("unknown", context, "string"),
          withChecks("unknown", context, "number"),
          untypedArrayBounds(schema)
        );
      }
    }

    const result = intersect(parts);

    if (members) {
      return result;
    }

    const type = legacyNullable(graph, schema)
      ? union([result, literal(null)])
      : result;

    if (schema["not"] === undefined || schema["not"] === false) {
      return type;
    }

    const negated = graph.child(node, "not");

    if (invalidPattern(graph, negated)) {
      warn(
        "Runtime validation skips a negated schema with an invalid pattern."
      );

      return type;
    }

    warn("This not constraint cannot be excluded from an unrestricted type.");
    const excluded = context.lower(negated, "Excluded");

    return {
      kind: "checked",
      type,
      constraint: { kind: "not", schema: excluded },
    };
  }

  lower(
    node: NodeRef,
    direction: Direction,
    hint: string,
    wire: Wire,
    role?: Role,
    parent?: NodeRef,
    inheritedRules?: Composition
  ): Expr {
    const schema = node.value;

    if (wire === "part" && schema !== false && this.media.binary.has(node.id)) {
      return "Blob";
    }

    if (!isRecord(schema)) {
      return schema === false ? "never" : "unknown";
    }

    const { graph } = this.model;

    const ref = schema["$ref"];
    const rules = inheritedRules ?? composition(graph, node, schema, direction);

    const reference = isString(ref)
      ? this.reference(node, ref, parent, wire, direction, rules)
      : undefined;

    if (reference !== undefined && graph.dialect !== "3.1") {
      return reference;
    }

    if (acceptsAll(schema["not"])) {
      return "never";
    }

    const unsupported = constraints.filter(
      (key) => schema[key] !== undefined && schema[key] !== false
    );

    if (unsupported.length > 0) {
      this.warn(node, `TypeScript cannot enforce ${unsupported.join(", ")}.`);
    }

    if (
      role === undefined &&
      rules?.int64 !== true &&
      enumerationOf(graph, node)
    ) {
      return this.declare(node, `${hint}Enum`, "enum");
    }

    const context: Context = {
      node,
      schema:
        wire === "part" && legacyFileFormat(graph, schema)
          ? { ...schema, format: "" }
          : schema,
      graph,
      direction,
      rules,
      warn: (message) => {
        this.warn(node, message);
      },
      lower: (child, suffix, inherited) =>
        this.lower(
          child,
          direction,
          hint + suffix,
          childWire(wire, node, child),
          undefined,
          inherited === true ? node : undefined,
          inherited === true ? rules : rules?.children.get(child.id)
        ),
    };

    return this.body(context, hint, role === "base", wire, reference);
  }

  declarations(): Declaration[] {
    const declarations: Declaration[] = [];

    // New external targets and extracted enums are interned while draining this queue.
    for (const [id, pending] of this.pending) {
      const { node, suggested, role, wire } = pending;
      const enumeration = enumerationOf(this.model.graph, node);

      declarations.push({
        ...pending,
        id,
        output:
          pending.output ??
          enumeration ??
          this.lower(node, "output", suggested, wire, role),
        input:
          pending.input ??
          enumeration ??
          this.lower(node, "input", suggested, wire, role),
      });
    }

    return declarations;
  }
}
