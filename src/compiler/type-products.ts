import * as ts from "typescript/ast";

import { isString } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { NodeRef } from "../ir.ts";
import { active, factory, walk } from "../typescript.ts";
import type { FieldUse } from "./field-products.ts";
import {
  conditionalGroup,
  elements,
  projectionGroups,
  properties,
  sequenceProduct,
  replaceFields,
} from "./field-products.ts";
import { taggedProduct } from "./tagged-products.ts";
import type { Enumeration } from "./types.ts";

export const typeProductLimit = 65_536;

interface Position {
  type: ts.TypeNode;
  scope: Projection | undefined;
  target?: Projection;
}

interface Projection {
  type: ts.TypeNode;
  uses: Set<Position>;
  positions: Map<ts.TypeNode, Position>;
  updates: Map<ts.Node, ts.Node>;
}

interface EnumUse {
  scope: Projection | undefined;
  name: string;
  ref: ts.TypeReferenceNode;
  literals: ts.TypeNode;
}

const indexSignature = null;

type Key = string | number | typeof indexSignature;

interface EnumField {
  name: Key;
  position: Position;
  template?: ts.TemplateLiteralTypeNode;
}

function overlappingFields(left: EnumField, right: EnumField) {
  const pattern = left.template ?? right.template;

  if (!pattern) {
    return true;
  }

  const { name, template } = left.template ? right : left;
  const prefix = pattern.head.text;
  const suffix = pattern.templateSpans.at(-1)?.literal.text ?? "";

  if (isString(name)) {
    return (
      name.startsWith(prefix) &&
      name.endsWith(suffix) &&
      pattern.templateSpans.every((span) => name.includes(span.literal.text))
    );
  }

  const head = template?.head.text ?? "";
  const tail = template?.templateSpans.at(-1)?.literal.text ?? "";

  return (
    (prefix.startsWith(head) || head.startsWith(prefix)) &&
    (suffix.endsWith(tail) || tail.endsWith(suffix))
  );
}

function matchFactors<T>(match: (left: T, right: T) => void) {
  const groups = new Map<Key, Map<Position, Set<T>>>();

  return (key: Key, factor: Position, value: T) => {
    const group = groups.get(key) ?? new Map<Position, Set<T>>();

    const matches =
      key === indexSignature
        ? groups.values()
        : [group, groups.get(indexSignature)];

    for (const candidates of matches) {
      for (const [other, entries] of candidates ?? []) {
        if (other !== factor) {
          for (const entry of entries) {
            match(entry, value);
          }
        }
      }
    }

    const entries = group.get(factor) ?? new Set<T>();
    group.set(factor, entries.add(value));
    groups.set(key, group);
  };
}

interface Choices {
  signature: string;
  terms: Map<number, ts.TypeNode>;
}

interface Column {
  field: ts.PropertySignatureDeclaration;
  sources: ts.PropertySignatureDeclaration[];
  values: Map<number, { owner: ts.TypeNode; value: ts.TypeNode }>;
}

function recordArm(type: ts.TypeNode) {
  const [guard, object] =
    ts.isIntersectionTypeNode(type) && type.types.length === 2
      ? type.types
      : [undefined, type];

  if (guard && guard.kind !== ts.SyntaxKind.ObjectKeyword) {
    return null;
  }

  if (!ts.isTypeLiteralNode(object)) {
    return null;
  }

  const last = object.members.at(-1);
  const index = last && ts.isIndexSignatureDeclaration(last) ? last : undefined;
  const members = index ? object.members.slice(0, -1) : object.members;

  return { guard, members, index };
}

const literalKeywords = new Map([
  [ts.SyntaxKind.StringLiteral, ts.SyntaxKind.StringKeyword],
  [ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.NumberKeyword],
  [ts.SyntaxKind.BigIntLiteral, ts.SyntaxKind.BigIntKeyword],
  [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.BooleanKeyword],
  [ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.BooleanKeyword],
]);

function indexedArm(type: ts.TypeNode) {
  const record = recordArm(type);

  if (
    !record?.index?.type ||
    record.guard ||
    record.members.length !== 1 ||
    record.index.parameters[0]?.type?.kind !== ts.SyntaxKind.StringKeyword
  ) {
    return null;
  }

  const [field] = record.members;

  if (
    !field ||
    !ts.isPropertySignatureDeclaration(field) ||
    field.modifiers ||
    field.postfixToken
  ) {
    return null;
  }

  const { type: value } = field;
  const { index } = record;

  return value && ts.isLiteralTypeNode(value)
    ? { field, value, index, domain: record.index.type }
    : null;
}

function projectedChoices(
  resolve: (type: ts.TypeNode) => ts.TypeNode,
  native: (type: ts.TypeNode) => boolean
) {
  const ids = new Map<string | ts.Node, number>();
  const keys = new Map<ts.Node, number>();
  const unions = new Map<ts.UnionTypeNode, Choices>();
  const updates = new Map<ts.Node, ts.Node>();
  const { emitContext } = active();

  function mergeDocs(keep: ts.Node, sources: ts.Node[]) {
    const docs = sources.flatMap(
      (item) => emitContext.getSyntheticLeadingComments(item) ?? []
    );

    if (docs.length) {
      const combined = new Map(docs.map((doc) => [doc.text, doc]));
      emitContext.setSyntheticLeadingComments(keep, [...combined.values()]);
    }
  }

  function children(node: ts.Node) {
    const parts: ts.Node[] = [];

    node.forEachChild((part) => {
      parts.push(part);
    });

    if (ts.isUnionTypeNode(node) || ts.isTypeLiteralNode(node)) {
      return parts.toSorted((a, b) => (keys.get(a) ?? 0) - (keys.get(b) ?? 0));
    }

    return parts;
  }

  function key(type: ts.Node) {
    const known = keys.get(type);

    if (known !== undefined) {
      return known;
    }

    let id = 0;

    for (const node of [...walk(type)].toReversed()) {
      const target = ts.isTypeReferenceNode(node) ? resolve(node) : node;

      const signature =
        target === node
          ? JSON.stringify([
              node.kind,
              "text" in node ? node.text : null,
              "operator" in node ? node.operator : null,
              children(node).map((part) => keys.get(part)),
            ])
          : target;

      id = ids.get(signature) ?? ids.size;
      ids.set(signature, id);
      keys.set(node, id);
    }

    return id;
  }

  function merge(left: ts.TypeNode, right: ts.TypeNode) {
    const pairs: [ts.Node, ts.Node][] = [[left, right]];

    for (const [keep, drop] of pairs) {
      mergeDocs(keep, [keep, drop]);

      const dest = children(keep);

      for (const [index, child] of children(drop).entries()) {
        const other = dest[index];

        if (other) {
          pairs.push([other, child]);
        }
      }
    }
  }

  function addTerm(terms: Map<number, ts.TypeNode>, item: ts.TypeNode) {
    const id = key(item);
    const existing = terms.get(id);

    if (existing) {
      merge(existing, item);

      return false;
    }

    terms.set(id, item);

    return true;
  }

  function choices(type: ts.UnionTypeNode) {
    const known = unions.get(type);

    if (known) {
      return known;
    }

    const terms = new Map<number, ts.TypeNode>();
    const pending: ts.TypeNode[] = [type];
    let repeated = false;

    for (let item = pending.pop(); item; item = pending.pop()) {
      if (ts.isParenthesizedTypeNode(item)) {
        pending.push(item.type);
      } else if (ts.isUnionTypeNode(item)) {
        for (const part of item.types.toReversed()) {
          pending.push(part);
        }
      } else if (!addTerm(terms, item)) {
        repeated = true;
      }
    }

    if (repeated) {
      updates.set(type, factory.createUnionTypeNode([...terms.values()]));
    }

    const signature = JSON.stringify(
      [...terms.keys()].toSorted((a, b) => a - b)
    );

    const result = { signature, terms };
    unions.set(type, result);

    return result;
  }

  function* tags(part: ts.TypeNode) {
    const group = resolve(part);

    if (!ts.isUnionTypeNode(group)) {
      return;
    }

    const { terms } = choices(group);
    const fields = new Map<string, Map<ts.TypeNode, number>>();

    for (const arm of terms.values()) {
      const object = resolve(arm);

      if (!ts.isTypeLiteralNode(object)) {
        return;
      }

      for (const { name, type, required } of properties(object)) {
        if (required !== true) {
          continue;
        }

        const target = resolve(type);

        const literal =
          ts.isUnionTypeNode(target) && target.types.length === 1
            ? target.types[0]
            : target;

        if (literal && ts.isLiteralTypeNode(literal)) {
          const values = fields.get(name) ?? new Map<ts.TypeNode, number>();
          values.set(arm, key(literal));
          fields.set(name, values);
        }
      }
    }

    for (const [name, values] of fields) {
      if (values.size === terms.size) {
        yield { name, part, values };
      }
    }
  }

  function sharedFactors(parts: readonly ts.TypeNode[]) {
    const groups = new Map<string, Choices>();
    const inlineUnions = new Set(parts.filter(ts.isUnionTypeNode));

    for (const part of inlineUnions) {
      const group = choices(part);
      groups.set(group.signature, group);
    }

    return (type: ts.UnionTypeNode) => {
      const group = choices(type);
      const shared = groups.get(group.signature);

      if (!shared || shared === group) {
        groups.set(group.signature, group);

        return false;
      }

      if (inlineUnions.has(type)) {
        for (const [id, item] of group.terms) {
          const kept = shared.terms.get(id);

          if (kept) {
            merge(kept, item);
          }
        }
      }

      return true;
    };
  }

  function valueKey(value: ts.TypeNode) {
    const target = resolve(value);

    const literals =
      ts.isLiteralTypeNode(target) ||
      (ts.isUnionTypeNode(target) &&
        choices(target).terms.values().every(ts.isLiteralTypeNode));

    return literals && !native(target) ? key(target) : key(value);
  }

  function remember(
    column: Column,
    owner: ts.TypeNode,
    field: ts.PropertySignatureDeclaration,
    value: ts.TypeNode
  ) {
    column.sources.push(field);
    const id = valueKey(value);

    if (!column.values.has(id) || !ts.isTypeReferenceNode(owner)) {
      column.values.set(id, { owner, value });
    }
  }

  function* recordArms(
    group: ts.UnionTypeNode,
    part: ts.TypeNode,
    count: (amount: number) => void
  ) {
    const groups = new Map([[group, part]]);

    for (const [union, parent] of groups) {
      for (const arm of choices(union).terms.values()) {
        const target = resolve(arm);
        const owner = ts.isTypeReferenceNode(arm) ? arm : parent;

        if (ts.isUnionTypeNode(target) && !native(target)) {
          if (!groups.has(target)) {
            count(choices(target).terms.size);
            groups.set(target, owner);
          }
        } else {
          yield { record: recordArm(target), owner };
        }
      }
    }
  }

  function columns(part: ts.TypeNode, count: (amount: number) => void) {
    const group = resolve(part);

    if (!ts.isUnionTypeNode(group)) {
      return null;
    }

    const fields: Column[] = [];
    let guard: ts.TypeNode | undefined;
    let index: ts.IndexSignatureDeclaration | undefined;

    for (const { record, owner } of recordArms(group, part, count)) {
      if (!record || !record.members.length) {
        return null;
      }

      const { members } = record;

      const sameIndex =
        index && record.index
          ? key(index) === key(record.index)
          : index === record.index;

      if (
        fields.length &&
        (!!record.guard !== !!guard ||
          fields.length !== members.length ||
          !sameIndex)
      ) {
        return null;
      }

      ({ guard, index } = record);

      for (const [i, field] of members.entries()) {
        if (
          !ts.isPropertySignatureDeclaration(field) ||
          !field.type ||
          field.modifiers
        ) {
          return null;
        }

        const column: Column = fields[i] ?? {
          field,
          sources: [],
          values: new Map(),
        };

        if (
          key(field.name) !== key(column.field.name) ||
          !!field.postfixToken !== !!column.field.postfixToken
        ) {
          return null;
        }

        remember(column, owner, field, field.type);
        fields[i] = column;
      }
    }

    return fields.filter(({ values }) => values.size > 1).length === 1
      ? { fields, guard, index }
      : null;
  }

  function documentField(result: ts.Node, { sources, values }: Column) {
    mergeDocs(result, sources);

    for (const { type } of sources) {
      const kept = type && values.get(valueKey(type));

      if (kept && kept.value !== type && !ts.isTypeReferenceNode(kept.owner)) {
        merge(kept.value, type);
      }
    }
  }

  return {
    addTerm,
    choices,
    columns,
    documentField,
    key,
    merge,
    mergeDocs,
    sharedFactors,
    tags,
    updates,
  };
}

function asUses(parts: readonly ts.TypeNode[]) {
  return parts.map((value) => ({ owner: value, value }));
}

function overflow(source: NodeRef) {
  return new GenerationError(
    "SCHEMA_EXPANSION",
    "A TypeScript intersection exceeds 65536 combinations of alternatives.",
    source.location
  );
}

// Measure the emitted projection, after container narrowing. Named unions
// distribute too, so register every declaration before following references.
export function typeProducts(unique: (name: string) => string) {
  const aliases = new Map<string, { type: ts.TypeNode; source: NodeRef }>();
  const widths = new Map<ts.TypeNode, number>();
  const origins = new WeakMap<ts.Node, "anyOf" | "checked">();
  const budgets = new Map<ts.IntersectionTypeNode, (amount: number) => void>();

  const nativeEnums = new Map<
    ts.TypeNode,
    { name: string; enumeration: Enumeration }
  >();

  const reduced = new Map<ts.IntersectionTypeNode, ts.TypeNode[]>();
  const generated = new Set<ts.Node>();
  const names = new Map<ts.Node, string>();

  function register(
    alias: ts.TypeAliasDeclaration,
    source: NodeRef,
    enumeration?: Enumeration,
    native = false
  ) {
    aliases.set(alias.name.text, { type: alias.type, source });

    if (enumeration) {
      widths.set(
        alias.type,
        enumeration.members.length + Number(enumeration.nullable)
      );

      if (native) {
        nativeEnums.set(alias.type, { name: alias.name.text, enumeration });
      }
    }
  }

  function referenceTarget(node: ts.Node) {
    return ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)
      ? aliases.get(node.typeName.text)?.type
      : undefined;
  }

  // bindTypes has already compressed transparent chains and rejected cycles.
  function resolve(type: ts.TypeNode): ts.TypeNode {
    if (ts.isParenthesizedTypeNode(type)) {
      return resolve(type.type);
    }

    const target = referenceTarget(type);

    return target ? resolve(target) : type;
  }

  function armReference(part: ts.TypeNode, arm: ts.TypeNode) {
    if (!ts.isTypeReferenceNode(part) || !ts.isIdentifier(part.typeName)) {
      return arm;
    }

    if (ts.isTypeReferenceNode(arm) && ts.isIdentifier(arm.typeName)) {
      return arm.typeArguments
        ? arm
        : factory.createTypeReferenceNode(arm.typeName.text);
    }

    const parent = aliases.get(part.typeName.text);

    if (!parent) {
      return arm;
    }

    const name = names.get(arm) ?? unique("IntersectionPart");
    names.set(arm, name);
    aliases.set(name, { type: arm, source: parent.source });

    return factory.createTypeReferenceNode(name);
  }

  const factors = projectedChoices(resolve, (type) => nativeEnums.has(type));

  const originalChoices = new WeakMap<ts.TypeNode, ts.TypeNode>();

  function compactFields(
    parts: ts.TypeNode[],
    count: (amount: number) => void
  ) {
    function create<T extends ts.Node>(node: T) {
      count(1);
      generated.add(node);

      return node;
    }

    function property(column: Column) {
      const { field, values } = column;

      const types = Array.from(values.values(), ({ owner, value }) =>
        ts.isLiteralTypeNode(value) ? value : armReference(owner, value)
      );

      const result = create(
        factory.createPropertySignature(
          undefined,
          field.name,
          field.postfixToken,
          types.length === 1
            ? types[0]
            : create(factory.createUnionTypeNode(types))
        )
      );

      factors.documentField(result, column);

      return result;
    }

    return parts.map((part) => {
      const record = factors.columns(part, count);

      if (!record) {
        return part;
      }

      const members: ts.TypeElement[] = record.fields.map(property);

      if (record.index) {
        members.push(record.index);
      }

      const object = create(factory.createTypeLiteralNode(members));

      const compact = record.guard
        ? create(factory.createIntersectionTypeNode([record.guard, object]))
        : object;

      originalChoices.set(compact, part);

      return compact;
    });
  }

  function generatedTerm(type: ts.Node, count?: (amount: number) => void) {
    generated.add(type);

    if (count && ts.isIntersectionTypeNode(type)) {
      budgets.set(type, count);
    }
  }

  function coversLiteral(index: ts.TypeNode, value: ts.LiteralTypeNode) {
    const terms = ts.isUnionTypeNode(index) ? index.types : [index];
    const { literal } = value;

    const kind = ts.isPrefixUnaryExpression(literal)
      ? literal.operand.kind
      : literal.kind;

    const keyword = literalKeywords.get(kind);

    if (
      !terms.every(
        (term) => ts.isKeywordTypeKind(term.kind) || ts.isLiteralTypeNode(term)
      )
    ) {
      return false;
    }

    return terms.some(
      (term) =>
        term.kind === ts.SyntaxKind.UnknownKeyword ||
        term.kind === keyword ||
        (ts.isLiteralTypeNode(term) && factors.key(term) === factors.key(value))
    );
  }

  function indexedPairs(parts: ts.TypeNode[]) {
    const fields = new Set<number>();
    const indexes = new Set<number>();
    const pairs = [];
    let fixedIndex = false;

    for (const part of parts) {
      // A separate open index interferes with literal own method keys.
      if (
        ts.isTypeLiteralNode(part) &&
        part.members.length === 1 &&
        properties(part).some(
          ({ name, type }) =>
            name === indexSignature &&
            type.kind === ts.SyntaxKind.UnknownKeyword
        )
      ) {
        continue;
      }

      if (!ts.isUnionTypeNode(part) || part.types.length !== 2) {
        return null;
      }

      const [a, b] = part.types.map(indexedArm);

      if (!a || !b) {
        return null;
      }

      const name = factors.key(a.field.name);
      const first = factors.key(a.index);
      const second = factors.key(b.index);

      if (fields.has(name) || name !== factors.key(b.field.name)) {
        return null;
      }

      fields.add(name);
      indexes.add(first).add(second);
      fixedIndex ||= first === second;

      const coversBothLiterals = (index: ts.TypeNode) =>
        coversLiteral(index, a.value) && coversLiteral(index, b.value);

      if (
        indexes.size > (fixedIndex ? 1 : 2) ||
        ![a.domain, b.domain].every(coversBothLiterals)
      ) {
        return null;
      }

      pairs.push(
        first < second ? { left: a, right: b } : { left: b, right: a }
      );
    }

    const [pair] = pairs;

    return pair ? { pairs, ...pair, fixedIndex } : null;
  }

  function compactIndexed(
    parts: ts.TypeNode[],
    count: (amount: number) => void
  ) {
    const indexed = indexedPairs(parts);

    if (!indexed || indexed.fixedIndex) {
      return null;
    }

    const { pairs } = indexed;

    function create<T extends ts.Node>(node: T) {
      count(1);
      generatedTerm(node, count);

      return node;
    }

    const mixed = pairs.map(({ left, right }) => {
      const { name } = left.field;

      const value = create(
        factory.createUnionTypeNode([left.value, right.value])
      );

      const field = create(
        factory.createPropertySignature(undefined, name, undefined, value)
      );

      factors.mergeDocs(field, [left.field, right.field]);

      return field;
    });

    const { left, right } = indexed;

    const both = create(
      factory.createIntersectionTypeNode([left.domain, right.domain])
    );

    const index = create(
      factory.createIndexSignature(undefined, left.index.parameters, both)
    );

    const records = [
      [...pairs.map((item) => item.left.field), left.index],
      [...pairs.map((item) => item.right.field), right.index],
      [...mixed, index],
    ].map((members) => create(factory.createTypeLiteralNode(members)));

    return create(factory.createUnionTypeNode(records));
  }

  function emittedTerms(type: ts.IntersectionTypeNode | ts.UnionTypeNode) {
    return ts.isIntersectionTypeNode(type)
      ? (reduced.get(type) ?? type.types)
      : type.types;
  }

  function hasCheck(node: ts.Node): boolean {
    const target = referenceTarget(node);

    return (
      origins.get(node) === "checked" ||
      (!!target && ts.isTypeReferenceNode(target) && hasCheck(target))
    );
  }

  const restricted = (type: ts.TypeNode) =>
    type.kind === ts.SyntaxKind.UnknownKeyword || hasCheck(type);

  // A satisfied anyOf still contributes names for fresh literals. The
  // surviving factors own any constraints on those names, including indexes.
  function impliedFields(
    parts: ts.TypeNode[],
    dropped: Map<ts.TypeNode, ts.TypeNode>,
    count: (amount: number) => void
  ) {
    const collect = projectionGroups(resolve, emittedTerms);
    const kept = parts.map((part) => dropped.get(part) ?? part);
    const { direct, groups: known } = collect(asUses(kept), true);

    if (known.has(indexSignature) || direct.keys().some(restricted)) {
      return null;
    }

    const satisfiedArms = new Set(dropped.values());

    for (const arm of satisfiedArms) {
      if (hasCheck(arm)) {
        return null;
      }

      const target = resolve(arm);

      if (target !== arm) {
        satisfiedArms.add(target);
      } else if (ts.isIntersectionTypeNode(arm) || ts.isUnionTypeNode(arm)) {
        for (const term of emittedTerms(arm)) {
          satisfiedArms.add(term);
        }
      } else if (walk(arm).some(hasCheck)) {
        return null;
      }
    }

    const removed = collect(asUses([...dropped.keys()]), true).groups;
    const members = [];

    for (const name of removed.keys()) {
      if (name !== indexSignature && !known.has(name)) {
        count(1);
        members.push(
          factory.createPropertySignature(
            undefined,
            factory.createStringLiteral(name),
            factory.createToken(ts.SyntaxKind.QuestionToken),
            factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)
          )
        );
      }
    }

    if (!members.length) {
      return null;
    }

    count(1);
    const extra = factory.createTypeLiteralNode(members);
    generatedTerm(extra);

    return extra;
  }

  function reduceOverflow(
    type: ts.IntersectionTypeNode,
    count: (amount: number) => void,
    retry: (parts: ts.TypeNode[]) => number
  ) {
    const seen = new Set<ts.TypeNode>();
    const owners = new Map<ts.TypeNode, ts.TypeNode>();

    function countOwnedFactors(part: ts.TypeNode, parent?: ts.TypeNode) {
      const target = resolve(part);

      if (seen.has(target)) {
        return;
      }

      seen.add(target);
      const owner = ts.isTypeReferenceNode(part) ? part : parent;

      if (ts.isIntersectionTypeNode(target)) {
        count(target.types.length);

        for (const child of target.types) {
          countOwnedFactors(child, owner);
        }

        return;
      }

      if (ts.isUnionTypeNode(target)) {
        count(factors.choices(target).terms.size);
      }

      owners.set(part, owner ?? part);
    }

    for (const part of type.types) {
      countOwnedFactors(part);
    }

    const required = new Set<number>();

    for (const record of seen) {
      if (ts.isTypeLiteralNode(record)) {
        for (const field of record.members) {
          if (ts.isPropertySignatureDeclaration(field) && !field.postfixToken) {
            required.add(factors.key(field));
          }
        }
      }
    }

    const implied = new Map<ts.TypeNode, ts.TypeNode | null>();

    function included(arm: ts.TypeNode): ts.TypeNode | null {
      const target = resolve(arm);

      if (target !== arm && hasCheck(arm)) {
        return included(target) ? arm : null;
      }

      if (seen.has(target)) {
        return target;
      }

      const known = implied.get(target);

      if (known !== undefined) {
        return known;
      }

      let covered: ts.TypeNode | null = null;

      if (ts.isUnionTypeNode(target)) {
        const match = nativeEnums.has(target)
          ? undefined
          : target.types.find(included);

        if (match) {
          covered = origins.get(target) === "anyOf" ? included(match) : target;
        }
      } else if (ts.isIntersectionTypeNode(target)) {
        covered = target.types.every(included) ? target : null;
      } else if (
        ts.isTypeLiteralNode(target) &&
        target.members.length > 0 &&
        target.members.every((field) => required.has(factors.key(field)))
      ) {
        covered = target;
      }

      implied.set(target, covered);

      return covered;
    }

    const dropped = new Map<ts.TypeNode, ts.TypeNode>();
    const original = [...owners.keys()];

    const candidates = original.filter((part) => {
      const target = resolve(part);

      const witness =
        ts.isUnionTypeNode(target) && !nativeEnums.has(target)
          ? factors
              .choices(target)
              .terms.values()
              .map(included)
              .find((arm) => arm !== null)
          : undefined;

      if (witness && origins.get(target) === "anyOf") {
        dropped.set(part, witness);
      }

      return !witness;
    });

    const joined = taggedProduct(
      candidates,
      {
        ...factors,
        armReference: (part, arm) =>
          armReference(owners.get(part) ?? part, arm),
      },
      (part) => {
        generatedTerm(part, count);
      },
      count
    );

    const parts = (joined ?? candidates).map((part) => {
      const owner = owners.get(part);

      return owner && owner !== part ? armReference(owner, part) : part;
    });

    const extra = dropped.size ? impliedFields(original, dropped, count) : null;

    if (extra) {
      parts.push(extra);
    }

    if (joined || candidates.length !== owners.size) {
      const size = retry(parts);

      if (size <= typeProductLimit) {
        return size;
      }
    }

    const compacted = compactFields(parts, count);

    if (compacted.some((part, i) => part !== parts[i])) {
      return retry(compacted);
    }

    const indexed = compactIndexed(parts, count);

    return indexed ? retry([indexed]) : typeProductLimit + 1;
  }

  function primitive(type: ts.TypeNode): boolean {
    if (ts.isUnionTypeNode(type)) {
      return type.types.every((member) => primitive(resolve(member)));
    }

    return (
      ts.isLiteralTypeNode(type) ||
      (ts.isKeywordTypeKind(type.kind) &&
        type.kind !== ts.SyntaxKind.ObjectKeyword)
    );
  }

  // A & (A & B) is A & B. Only descend through intersections. A union
  // or a property starts a separate set of choices.
  function reduceProduct(
    type: ts.IntersectionTypeNode,
    measure: (type: ts.TypeNode) => number,
    members: readonly ts.TypeNode[] = type.types
  ): number {
    const seen = new Set<ts.TypeNode>();
    const shared = factors.sharedFactors(members);
    const parts: ts.TypeNode[] = [];
    const budget = members === type.types ? budgets.get(type) : undefined;
    let product = 1;
    let scalars = 0;

    function size() {
      return product * Math.max(scalars, 1);
    }

    function preserveReference(member: ts.TypeNode, start: number) {
      if (ts.isTypeReferenceNode(member)) {
        budgets.get(type)?.(parts.length - start);

        for (const [index, part] of parts.slice(start).entries()) {
          parts[start + index] = armReference(member, part);
        }
      }
    }

    function collect(member: ts.TypeNode): boolean {
      const target = resolve(member);

      if (
        seen.has(target) ||
        (ts.isUnionTypeNode(target) &&
          !nativeEnums.has(target) &&
          shared(target))
      ) {
        return false;
      }

      seen.add(target);

      if (ts.isIntersectionTypeNode(target)) {
        const start = parts.length;
        let complete = true;

        measure(target);

        for (const part of reduced.get(target) ?? target.types) {
          if (!collect(part)) {
            complete = false;
          }

          if (size() > typeProductLimit) {
            return false;
          }
        }

        if (!complete) {
          preserveReference(member, start);

          return false;
        }

        // All factors were new. Keep the alias instead of its expansion.
        parts.length = start;
      } else {
        const alternatives = measure(target);

        // TypeScript intersects unions of primitive values before it
        // distributes the remaining terms. Each survivor came from one union.
        if (alternatives > 1 && primitive(target)) {
          scalars += alternatives;
        } else {
          product *= alternatives;
        }
      }

      parts.push(member);

      return true;
    }

    for (const member of members) {
      collect(member);

      if (size() > typeProductLimit) {
        return budget
          ? reduceOverflow(type, budget, (retry) =>
              reduceProduct(type, measure, retry)
            )
          : typeProductLimit + 1;
      }
    }

    if (type.types.some((part, index) => part !== parts[index])) {
      reduced.set(type, parts);
    } else if (
      budget &&
      size() * parts.length <= typeProductLimit &&
      indexedPairs(parts)
    ) {
      // Required preserves these discriminants and checks own method keys
      // against the index. TypeScript maps each field in each combination.
      budget(2);
      const intersection = factory.createIntersectionTypeNode(parts);
      generated.add(intersection);
      factors.updates.set(
        type,
        factory.createTypeReferenceNode("Required", [intersection])
      );
    }

    return size();
  }

  function width(type: ts.TypeNode): number {
    const known = widths.get(type);

    if (known !== undefined) {
      return known;
    }

    const product = ts.isIntersectionTypeNode(type);

    if (!product && !ts.isUnionTypeNode(type)) {
      return type.kind === ts.SyntaxKind.BooleanKeyword ? 2 : 1;
    }

    let count = product ? 1 : 0;

    const terms = product
      ? type.types
      : [...factors.choices(type).terms.values()];

    for (const part of new Set(terms.map(resolve))) {
      const size = width(part);
      const distributes = product && count > 1 && size > 1;
      count = product ? count * size : count + size;

      if (distributes || count > typeProductLimit) {
        count = product ? reduceProduct(type, width) : typeProductLimit + 1;
        break;
      }
    }

    widths.set(type, count);

    return count;
  }

  function fieldReference({ owner, value }: FieldUse) {
    return armReference(owner, value);
  }

  function tooWide(types: ts.TypeNode[]) {
    return types.reduce((n, type) => n * width(type), 1) > typeProductLimit;
  }

  const recursiveRecords = new Map<
    ts.TypeLiteralNode,
    (amount: number) => void
  >();

  // A & B also intersects A[K] and B[K]. When a fixed field still has too
  // many combinations, put its reduced product in one local alias.
  function projectFields(root: ts.IntersectionTypeNode, source: NodeRef) {
    const count = budgets.get(root);
    const projecting = Symbol("projecting");
    const memo = new Map<string, string | null | typeof projecting>();
    const ids = new Map<ts.TypeNode, number>();

    function identity(node: ts.TypeNode) {
      const id = ids.get(node) ?? ids.size;
      ids.set(node, id);

      return id;
    }

    function create<T extends ts.Node>(node: T) {
      count?.(1);
      generatedTerm(node, count);

      return node;
    }

    const collect = projectionGroups(resolve, emittedTerms);

    let inline: Set<ts.Node> | undefined;

    function nameProjection(type: ts.TypeNode) {
      count?.(1);
      const name = unique("IntersectionPart");
      names.set(type, name);
      aliases.set(name, { type, source });

      return name;
    }

    // Inline A & B shares a checker identity. Distinct aliases of that
    // product can still distribute, so reuse an alias only at an inline site.
    function shareIntersections(uses: FieldUse[], remaining: Set<ts.TypeNode>) {
      const named = new Map<number, ts.TypeReferenceNode>();
      const products = new Set<ts.IntersectionTypeNode>();

      for (const { value } of uses) {
        if (ts.isIntersectionTypeNode(value) && remaining.has(value)) {
          products.add(value);
        } else if (ts.isTypeReferenceNode(value)) {
          const target = resolve(value);

          if (ts.isIntersectionTypeNode(target) && remaining.has(target)) {
            named.set(factors.key(target), value);
          }
        }
      }

      const seen = new Set<number>();

      for (const product of products) {
        const key = factors.key(product);
        const ref = named.get(key);

        if (ref && resolve(ref) !== product) {
          factors.merge(resolve(ref), product);
          reduced.set(product, [ref]);
          remaining.delete(product);
        } else if (product.types.every(referenceTarget)) {
          if (seen.has(key)) {
            remaining.delete(product);
          }

          seen.add(key);
        }
      }
    }

    // Each inline record creates a fresh type in the checker. Give matching
    // unions one emitted identity before counting them as a single choice.
    function shareInline(targets: ts.TypeNode[], uses: FieldUse[]) {
      inline ??= new Set(walk(root));

      const candidates = targets
        .filter(ts.isUnionTypeNode)
        .filter(
          (type) =>
            inline?.has(type) === true &&
            !generated.has(type) &&
            !names.has(type) &&
            !walk(type).some(ts.isTypeReferenceNode)
        );

      const remaining = new Set(targets);
      shareIntersections(uses, remaining);

      for (const [first, ...rest] of Map.groupBy(
        candidates,
        factors.key
      ).values()) {
        if (!first || !rest.length) {
          continue;
        }

        const name = nameProjection(first);

        for (const type of rest) {
          factors.merge(first, type);
          factors.updates.set(type, factory.createTypeReferenceNode(name));
          remaining.delete(type);
        }
      }

      return [...remaining];
    }

    function needsProjection(uses: FieldUse[], seen: Set<string>): boolean {
      const distinct = new Map<string | ts.TypeNode, ts.TypeNode>();

      for (const { value } of uses) {
        const update = factors.updates.get(value);

        const type = resolve(
          update && ts.isTypeReferenceNode(update) ? update : value
        );

        const id =
          ts.isUnionTypeNode(type) &&
          !nativeEnums.has(type) &&
          type.types.every(ts.isTypeReferenceNode)
            ? factors.choices(type).signature
            : type;

        distinct.set(id, type);
      }

      let targets = [...distinct.values()];

      if (targets.length < 2 || targets.every(primitive)) {
        return false;
      }

      const key = targets.map(identity).join(" ");

      if (seen.has(key)) {
        return false;
      }

      seen.add(key);

      if (tooWide(targets)) {
        targets = shareInline(targets, uses);

        if (targets.length < 2) {
          return false;
        }

        if (tooWide(targets)) {
          return true;
        }
      }

      const { groups, arrays } = collect(asUses(targets), true);

      for (const fields of groups.values()) {
        if (fields.length > 1 && needsProjection(fields, seen)) {
          return true;
        }
      }

      return arrays.length > 1 && needsProjection(arrays, seen);
    }

    function intersect(uses: FieldUse[]) {
      count?.(uses.length + 1);

      const product = factory.createIntersectionTypeNode(
        uses.map(fieldReference)
      );

      if (count) {
        budgets.set(product, count);
      }

      if (width(product) > typeProductLimit) {
        throw overflow(source);
      }

      return emittedTerms(product);
    }

    function project(
      uses: FieldUse[],
      descend: (parts: FieldUse[]) => ts.TypeNode[] | undefined
    ) {
      const targets = [
        ...new Set(uses.map(({ value }) => resolve(value))),
      ].filter((target) => target.kind !== ts.SyntaxKind.UnknownKeyword);

      if (targets.length < 2 || targets.every(primitive)) {
        return null;
      }

      const key = targets.map(identity).join(" ");

      const cached = memo.get(key);

      if (cached !== undefined) {
        return cached === projecting ? null : cached;
      }

      memo.set(key, projecting);

      const smaller = tooWide(targets) ? intersect(uses) : undefined;

      const result = descend(smaller ? asUses(smaller) : uses) ?? smaller;

      const name = result
        ? nameProjection(factory.createIntersectionTypeNode([...result]))
        : null;

      memo.set(key, name);

      return name;
    }

    function split(
      direct: Map<ts.TypeNode, FieldUse>,
      choice: ts.UnionTypeNode,
      retry: (parts: FieldUse[]) => ts.TypeNode[] | undefined
    ) {
      const site = direct.get(choice);

      if (!site || !count) {
        throw overflow(source);
      }

      const parts = Array.from(direct.values(), fieldReference);
      const compact = compactFields(parts, count);

      if (compact.some((part, i) => part !== parts[i])) {
        return retry(asUses(compact)) ?? compact;
      }

      const rest = [...direct.values()].filter((item) => item !== site);
      const arms: ts.TypeNode[] = [];
      let changed = false;

      for (const value of factors.choices(choice).terms.values()) {
        count(rest.length + 1);

        const uses = [...rest, { owner: site.owner, value }];
        const smaller = retry(uses);
        changed ||= !!smaller;
        arms.push(
          create(
            factory.createIntersectionTypeNode(
              smaller ?? uses.map(fieldReference)
            )
          )
        );
      }

      return changed ? [create(factory.createUnionTypeNode(arms))] : undefined;
    }

    function fieldKey(type: ts.TypeNode) {
      return factors.key(resolve(type));
    }

    // A record with a union property need not satisfy the union of records.
    // Retain the shared choices on the child when the full index still fits.
    function restoreChoices(
      indexes: FieldUse[],
      domains: Set<number>[],
      covered: Map<ts.TypeNode, ts.TypeReferenceNode>,
      updates: Map<string | null, ts.TypeReferenceNode>
    ) {
      const restore = new Map<ts.TypeNode, ts.TypeNode[]>();
      const keys = new Set(domains.flatMap((domain) => [...domain]));

      let total = indexes.reduce(
        (n, { value }) => n * width(resolve(value)),
        1
      );

      for (const [target, reference] of covered) {
        const parts: ts.TypeNode[] = [reference];
        let size = width(target);

        if (ts.isIntersectionTypeNode(target)) {
          for (const part of target.types) {
            const original = originalChoices.get(part);

            if (original && keys.has(fieldKey(original))) {
              parts.push(original);
              size *= width(resolve(original));
            }
          }
        }

        total += size;

        if (total > typeProductLimit) {
          return false;
        }

        if (parts.length > 1) {
          restore.set(target, parts);
        }
      }

      if (!restore.size) {
        return false;
      }

      for (const [target, parts] of restore) {
        count?.(parts.length);
        const type = create(factory.createIntersectionTypeNode(parts));
        covered.set(
          target,
          factory.createTypeReferenceNode(nameProjection(type))
        );
      }

      for (const [name, reference] of updates) {
        const child = covered.get(resolve(reference));

        if (child) {
          updates.set(name, child);
        }
      }

      return true;
    }

    // A projected field must fit each index, even as a fresh object literal.
    // An index can contain the original field alongside other alternatives.
    function compactIndex(
      groups: Map<string | null, FieldUse[]>,
      updates: Map<string | null, ts.TypeReferenceNode>
    ) {
      const indexes = groups.get(indexSignature);

      if (!count || !indexes || !updates.size) {
        return null;
      }

      const domains = indexes.flatMap(({ value }) => {
        const type = resolve(value);

        if (type.kind === ts.SyntaxKind.UnknownKeyword) {
          return [];
        }

        const members = ts.isUnionTypeNode(type)
          ? type.types.map(fieldKey)
          : [];

        return [new Set(members).add(factors.key(type))];
      });

      const covered = new Map<ts.TypeNode, ts.TypeReferenceNode>();

      for (const [name, reference] of updates) {
        if (name === indexSignature) {
          continue;
        }

        const fields = groups.get(name) ?? [];
        const keys = new Set(fields.map(({ value }) => fieldKey(value)));

        if (
          domains.length &&
          domains.every((domain) => !domain.isDisjointFrom(keys))
        ) {
          covered.set(resolve(reference), reference);
        }
      }

      if (!covered.size) {
        return null;
      }

      const projected = updates.get(indexSignature);

      const preserve =
        !projected && restoreChoices(indexes, domains, covered, updates);

      const shared = new Map<number, ts.TypeNode>();

      const compact = (part: ts.TypeNode) => {
        const [replacement = part] = compactFields([part], count);

        if (replacement !== part) {
          shared.set(fieldKey(part), replacement);
        }

        return replacement;
      };

      const compactValue = (use: FieldUse) => {
        const original = fieldReference(use);
        const value = compact(original);

        if (value !== original || !ts.isUnionTypeNode(value)) {
          return value;
        }

        const members = value.types.map(compact);

        for (const [i, member] of members.entries()) {
          if (member !== value.types[i]) {
            return create(factory.createUnionTypeNode(members));
          }
        }

        return value;
      };

      count(indexes.length + covered.size);

      const index =
        projected ??
        create(
          factory.createIntersectionTypeNode(
            indexes.map(preserve ? fieldReference : compactValue)
          )
        );

      const values = factory.createUnionTypeNode([index, ...covered.values()]);

      updates.set(
        indexSignature,
        factory.createTypeReferenceNode(nameProjection(values))
      );

      return shared;
    }

    function visit(parts: FieldUse[]): ts.TypeNode[] | undefined {
      const group = collect(parts, false);
      const { direct, groups, arrays } = group;
      const choice = conditionalGroup(group, collect, needsProjection);

      if (choice) {
        return split(direct, choice, visit);
      }

      const updates = new Map<string | null, ts.TypeReferenceNode>();

      for (const [key, uses] of groups) {
        if (uses.length === 1) {
          continue;
        }

        const name = project(uses, visit);

        if (name !== null) {
          updates.set(key, factory.createTypeReferenceNode(name));
        }
      }

      const shared = compactIndex(groups, updates);

      const align = arrays.length > 1 && needsProjection(arrays, new Set());

      if (!updates.size && !align) {
        return undefined;
      }

      const result: ts.TypeNode[] = [];

      for (const [type, { owner, value }] of direct) {
        if (align && (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type))) {
          continue;
        }

        const updated = ts.isTypeLiteralNode(type)
          ? replaceFields(type, updates, {
              create,
              reference: (field) => {
                const replacement = shared?.get(fieldKey(field));

                return replacement
                  ? armReference(field, replacement)
                  : armReference(owner, field);
              },
              mergeDocs: factors.mergeDocs,
            })
          : undefined;

        result.push(
          updated ?? (owner === value ? value : armReference(owner, value))
        );
      }

      if (align) {
        const items = sequenceProduct(direct, create, (uses) => {
          const name = project(uses, visit);

          if (name !== null) {
            return factory.createTypeReferenceNode(name);
          }

          count?.(uses.length);

          const members = uses.map(fieldReference);

          return create(factory.createIntersectionTypeNode(members));
        });

        result.push(items);
      }

      return result;
    }

    const parts = visit(asUses(emittedTerms(root)));

    if (parts) {
      reduced.set(root, parts);
    }

    if (!count) {
      return;
    }

    // A single constrained array contributes no competing field group,
    // but its items can still refer back to this product.
    const { direct, arrays } = collect(asUses(emittedTerms(root)), true);

    const recursive = (type: ts.TypeNode) =>
      type === root ||
      (ts.isUnionTypeNode(type) &&
        type.types.some((part) => resolve(part) === root));

    if (
      !ids.keys().some(recursive) &&
      !arrays.some(({ value }) => recursive(resolve(value)))
    ) {
      return;
    }

    for (const { value } of direct.values()) {
      if (
        ts.isTypeLiteralNode(value) &&
        properties(value).some(
          ({ type }) =>
            type.kind !== ts.SyntaxKind.UnknownKeyword &&
            type.kind !== ts.SyntaxKind.NeverKeyword
        )
      ) {
        recursiveRecords.set(value, count);
      }
    }
  }

  const checked = new Set<ts.IntersectionTypeNode>();

  function check(type: ts.Node, source: NodeRef) {
    const pending = [type];

    for (const root of pending) {
      for (const node of walk(root)) {
        if (!ts.isIntersectionTypeNode(node) || checked.has(node)) {
          continue;
        }

        checked.add(node);

        if (width(node) > typeProductLimit) {
          throw overflow(source);
        }

        projectFields(node, source);

        for (const part of reduced.get(node) ?? []) {
          if (generated.has(part)) {
            pending.push(part);
          }
        }
      }
    }
  }

  function checkDeclarations() {
    for (const { type, source } of aliases.values()) {
      check(type, source);
    }
  }

  // Distinct TS enums can intersect to never even when their values overlap.
  function structuralEnums(updates: Map<ts.Node, ts.Node>) {
    const projected = new Map<Projection, string>();

    if (nativeEnums.size < 2) {
      return projected;
    }

    const pending: Position[][] = [];
    const seen = new Map<Position, Set<Position>>();
    const roots = new Map<ts.TypeNode, Position>();
    const projections = new Map<ts.TypeNode, Map<ts.TypeNode, Projection>>();

    function position(type: ts.TypeNode, scope?: Projection): Position {
      const positions = scope?.positions ?? roots;
      const site = positions.get(type) ?? { type, scope };
      positions.set(type, site);

      return site;
    }

    function project(site: Position, type: ts.TypeNode, other: ts.TypeNode) {
      const references =
        projections.get(site.type) ?? new Map<ts.TypeNode, Projection>();

      const projection: Projection = site.target ??
        references.get(other) ?? {
          type,
          uses: new Set(),
          positions: new Map(),
          updates: new Map(),
        };

      projection.uses.add(site);
      site.target = projection;
      references.set(other, projection);
      projections.set(site.type, references);

      return projection;
    }

    for (const type of widths.keys()) {
      if (ts.isIntersectionTypeNode(type)) {
        const parts = emittedTerms(type);

        if (parts.length > 1) {
          pending.push(parts.map((part) => position(part)));
        }
      }
    }

    function compare(left: Position, right: Position) {
      if (
        ts.isUnionTypeNode(left.type) &&
        ts.isUnionTypeNode(right.type) &&
        factors.key(left.type) === factors.key(right.type)
      ) {
        return;
      }

      const previous = seen.get(left) ?? new Set<Position>();

      if (left.type !== right.type && !previous.has(right)) {
        seen.set(left, previous.add(right));
        pending.push([left, right]);
      }
    }

    function redirect(
      ref: ts.TypeNode,
      scope: Projection | undefined,
      name: string
    ) {
      if (scope && !projected.has(scope)) {
        projected.set(scope, unique("IntersectionPart"));
      }

      (scope?.updates ?? updates).set(
        ref,
        factory.createTypeReferenceNode(name)
      );
    }

    function replace({ name, ref, scope, literals }: EnumUse) {
      if (!(scope?.updates ?? updates).has(ref)) {
        const id = names.get(literals) ?? unique(`${name}Value`);
        names.set(literals, id);
        redirect(ref, scope, id);
      }
    }

    function* enumFields(
      type: ts.TypeLiteralNode,
      scope: Projection | undefined,
      compareTemplateIndexes: boolean
    ) {
      for (const field of properties(type)) {
        yield {
          field: { name: field.name, position: position(field.type, scope) },
        };
      }

      const [index] = type.members;

      if (
        compareTemplateIndexes &&
        index &&
        ts.isIndexSignatureDeclaration(index) &&
        index.type
      ) {
        const template = index.parameters[0]?.type;

        if (template && ts.isTemplateLiteralTypeNode(template)) {
          yield {
            field: {
              name: indexSignature,
              position: position(index.type, scope),
              template,
            },
          };
        }
      }
    }

    function* alternatives(factor: Position, other: ts.TypeNode) {
      const choices = new Set([factor]);

      for (const site of choices) {
        const { type, scope } = site;

        if (ts.isParenthesizedTypeNode(type)) {
          choices.add(position(type.type, scope));
        } else if (
          ts.isIntersectionTypeNode(type) ||
          ts.isUnionTypeNode(type)
        ) {
          for (const part of emittedTerms(type)) {
            choices.add(position(part, scope));
          }
        } else if (ts.isTypeReferenceNode(type)) {
          const target = resolve(type);
          const native = nativeEnums.get(target);

          if (native) {
            yield { ...native, ref: type, scope, literals: target };
          } else if (target !== type) {
            choices.add(position(target, project(site, target, other)));
          }
        } else if (ts.isTypeLiteralNode(type)) {
          yield* enumFields(type, scope, type !== factor.type);
        } else if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) {
          yield elements(type, scope);
        }
      }
    }

    function compareItems(
      left: ReturnType<typeof elements<Projection | undefined>>,
      right: ReturnType<typeof elements<Projection | undefined>>
    ) {
      const length = Math.max(left.prefix.length, right.prefix.length);

      for (let index = 0; index <= length; index += 1) {
        const a = left.prefix[index] ?? left.rest;
        const b = right.prefix[index] ?? right.rest;

        if (a && b) {
          compare(position(a, left.scope), position(b, right.scope));
        }
      }
    }

    function match(parts: Position[]) {
      const field = matchFactors<EnumField>((left, right) => {
        if (overlappingFields(left, right)) {
          compare(left.position, right.position);
        }
      });

      const array = matchFactors(compareItems);

      const member = matchFactors<EnumUse>((left, right) => {
        if (left.name !== right.name) {
          replace(left);
          replace(right);
        }
      });

      for (const [index, part] of parts.entries()) {
        const other = parts.length === 2 ? parts[1 - index] : undefined;

        for (const entry of alternatives(part, other?.type ?? part.type)) {
          if ("field" in entry) {
            field(entry.field.name, part, entry.field);
          } else if ("prefix" in entry) {
            array(0, part, entry);
          } else {
            for (const { value } of entry.enumeration.members) {
              member(value, part, entry);
            }
          }
        }
      }
    }

    for (const parts of pending) {
      match(parts);
    }

    for (const [projection, name] of projected) {
      for (const { type, scope } of projection.uses) {
        redirect(type, scope, name);
      }
    }

    return projected;
  }

  // Recursive products can fail assignment when the checker sees a fresh
  // inline record on each side. Share only the anonymous factors themselves.
  function shareRecords() {
    const { emitContext } = active();

    function requiresOwnDeclaration(node: ts.Node) {
      return (
        ts.isTypeReferenceNode(node) ||
        generated.has(node) ||
        names.has(node) ||
        emitContext.getSyntheticLeadingComments(node)?.length
      );
    }

    const records = recursiveRecords
      .keys()
      .filter((record) => !walk(record).some(requiresOwnDeclaration));

    for (const [first, ...rest] of Map.groupBy(records, factors.key).values()) {
      if (!first || !rest.length) {
        continue;
      }

      recursiveRecords.get(first)?.(1);
      const name = unique("IntersectionPart");
      names.set(first, name);

      for (const part of rest) {
        factors.updates.set(part, factory.createTypeReferenceNode(name));
      }
    }
  }

  // TypeScript distributes before it can remove duplicates. Emit the same
  // factors we measured, naming extracted terms so recursive fields stay finite.
  function simplify(statements: ts.Statement[]) {
    const { updates } = factors;
    const projected = structuralEnums(updates);

    shareRecords();

    if (reduced.size + updates.size === 0) {
      return statements;
    }

    const { emitContext } = active();

    for (const [type, parts] of reduced) {
      const direct = new Set(type.types);

      for (const part of parts) {
        if (
          !direct.has(part) &&
          !generated.has(part) &&
          !ts.isTypeReferenceNode(part) &&
          !names.has(part)
        ) {
          names.set(part, unique("IntersectionPart"));
        }
      }

      updates.set(type, factory.createIntersectionTypeNode(parts));
    }

    const updated = (node: ts.Node) => updates.get(node) ?? node;

    function rewrite(root: ts.Node, changes: Map<ts.Node, ts.Node>) {
      const nodes = [...walk(root)];

      if (
        changes === updates &&
        !nodes.some((node) => changes.has(node) || names.has(node))
      ) {
        return;
      }

      function rewriteChildren(
        node: ts.Node,
        visit: (child: ts.Node) => ts.Node
      ) {
        return ts.visitEachChild(changes.get(node) ?? updated(node), visit);
      }

      function substitute(node: ts.Node): ts.Node {
        if (generated.has(node)) {
          return rewriteChildren(node, substitute);
        }

        const name = names.get(node);

        return name === undefined
          ? (changes.get(node) ?? updated(node))
          : factory.createTypeReferenceNode(name);
      }

      for (const node of nodes.toReversed()) {
        const next = rewriteChildren(node, substitute);

        if (node !== next) {
          const docs = emitContext.getSyntheticLeadingComments(node);

          if (docs) {
            emitContext.setSyntheticLeadingComments(next, [...docs]);
          }

          changes.set(node, next);
        }
      }
    }

    for (const [{ type, updates: local }, name] of projected) {
      rewrite(type, local);
      names.set(local.get(type) ?? type, name);
    }

    for (const type of names.keys()) {
      rewrite(type, updates);
    }

    for (const statement of statements) {
      rewrite(statement, updates);
    }

    return [
      ...Array.from(names, ([type, name]) =>
        factory.createTypeAliasDeclaration(
          undefined,
          factory.createIdentifier(name),
          undefined,
          ts.visitNode(type, updated, ts.isTypeNode)
        )
      ),
      ...statements.map((statement) =>
        ts.visitNode(statement, updated, ts.isStatement)
      ),
    ];
  }

  return {
    register,
    checkDeclarations,
    check,
    simplify,
    budgets,
    widths,
    origins,
  };
}
