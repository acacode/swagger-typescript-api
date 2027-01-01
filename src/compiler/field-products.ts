import * as ts from "typescript/ast";

import { factory } from "../typescript.ts";

export interface FieldUse {
  owner: ts.TypeNode;
  value: ts.TypeNode;
}

type Direct = Map<ts.TypeNode, FieldUse>;

type Create = <T extends ts.Node>(node: T) => T;

const indexSignature = null;

export function elements<T>(
  node: ts.ArrayTypeNode | ts.TupleTypeNode,
  scope: T
) {
  const prefix: ts.TypeNode[] = [];
  let min = 0;

  if (ts.isArrayTypeNode(node)) {
    return { prefix, rest: node.elementType, scope, min };
  }

  for (const item of node.elements) {
    if (ts.isRestTypeNode(item) && ts.isArrayTypeNode(item.type)) {
      return { prefix, rest: item.type.elementType, scope, min };
    }

    if (ts.isOptionalTypeNode(item)) {
      prefix.push(item.type);
    } else {
      prefix.push(item);
      min += 1;
    }
  }

  return { prefix, rest: null, scope, min };
}

const stringIndex = (field: ts.IndexSignatureDeclaration) =>
  field.parameters[0]?.type?.kind === ts.SyntaxKind.StringKeyword;

export function* properties(node: ts.TypeLiteralNode) {
  for (const field of node.members) {
    if (
      ts.isPropertySignatureDeclaration(field) &&
      field.type &&
      (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))
    ) {
      yield {
        name: field.name.text,
        type: field.type,
        required: !field.postfixToken,
      };
    } else if (
      ts.isIndexSignatureDeclaration(field) &&
      stringIndex(field) &&
      field.type
    ) {
      yield { name: indexSignature, type: field.type };
    }
  }
}

function itemUnion(type: ts.ArrayTypeNode | ts.TupleTypeNode) {
  const { prefix, rest } = elements(type, undefined);

  if (rest) {
    prefix.push(rest);
  }

  return prefix.length === 1 && prefix[0]
    ? prefix[0]
    : factory.createUnionTypeNode(prefix);
}

export function projectionGroups(
  resolve: (type: ts.TypeNode) => ts.TypeNode,
  terms: (
    type: ts.IntersectionTypeNode | ts.UnionTypeNode
  ) => readonly ts.TypeNode[]
) {
  const items = new Map<ts.TypeNode, ts.TypeNode>();

  return (parts: FieldUse[], throughUnions: boolean) => {
    const pending = [...parts];
    const direct: Direct = new Map();
    const groups = new Map<string | null, FieldUse[]>();
    const arrays: FieldUse[] = [];
    const seen = new Set<ts.TypeNode>();

    function add(type: ts.TypeNode, value: ts.TypeNode, owner: ts.TypeNode) {
      if (
        ts.isIntersectionTypeNode(type) ||
        (throughUnions && ts.isUnionTypeNode(type))
      ) {
        for (const term of terms(type)) {
          pending.push({ owner, value: term });
        }

        return;
      }

      direct.set(type, { owner, value });

      if (ts.isTypeLiteralNode(type)) {
        for (const field of properties(type)) {
          const group = groups.get(field.name) ?? [];
          group.push({ owner, value: field.type });
          groups.set(field.name, group);
        }
      } else if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) {
        const item = items.get(type) ?? itemUnion(type);
        items.set(type, item);

        if (item.kind !== ts.SyntaxKind.UnknownKeyword) {
          arrays.push({ owner, value: item });
        }
      }
    }

    for (const use of pending) {
      const { value } = use;
      const type = resolve(value);

      if (!seen.has(type)) {
        seen.add(type);
        add(type, value, ts.isTypeReferenceNode(value) ? value : use.owner);
      }
    }

    return { direct, groups, arrays };
  };
}

type Collect = ReturnType<typeof projectionGroups>;

const arrayItems = Symbol("array items");

export function conditionalGroup(
  { direct, groups, arrays }: ReturnType<Collect>,
  collect: Collect,
  needsProjection: (fields: FieldUse[], seen: Set<string>) => boolean
) {
  if (direct.size < 2) {
    return null;
  }

  const candidates = new Map<
    string | null | typeof arrayItems,
    Map<ts.UnionTypeNode, FieldUse[]>
  >();

  function add(
    key: string | null | typeof arrayItems,
    choice: ts.UnionTypeNode,
    fields: FieldUse[]
  ) {
    const group =
      candidates.get(key) ?? new Map<ts.UnionTypeNode, FieldUse[]>();

    group.set(choice, fields);
    candidates.set(key, group);
  }

  for (const [type, use] of direct) {
    if (ts.isUnionTypeNode(type)) {
      const possible = collect([use], true);

      for (const [key, group] of possible.groups) {
        add(key, type, group);
      }

      if (possible.arrays.length) {
        add(arrayItems, type, possible.arrays);
      }
    }
  }

  const seen = new Set<string>();

  for (const [key, candidate] of candidates) {
    const fixed = key === arrayItems ? arrays : (groups.get(key) ?? []);

    if (candidate.size + fixed.length > 1) {
      const uses = [...fixed, ...[...candidate.values()].flat()];

      if (needsProjection(uses, seen)) {
        return candidate.keys().next().value ?? null;
      }
    }
  }

  return null;
}

export function replaceFields(
  type: ts.TypeLiteralNode,
  updates: Map<string | null, ts.TypeReferenceNode>,
  {
    create,
    reference,
    mergeDocs,
  }: {
    create: Create;
    reference: (type: ts.TypeNode) => ts.TypeNode;
    mergeDocs: (field: ts.Node, sources: ts.Node[]) => void;
  }
) {
  if (!properties(type).some(({ name }) => updates.has(name))) {
    return null;
  }

  const members = type.members.map((item) => {
    if (
      !(
        ts.isPropertySignatureDeclaration(item) ||
        (ts.isIndexSignatureDeclaration(item) && stringIndex(item))
      ) ||
      !item.type
    ) {
      return item;
    }

    let name: string | null = indexSignature;

    if (ts.isPropertySignatureDeclaration(item)) {
      if (!ts.isIdentifier(item.name) && !ts.isStringLiteral(item.name)) {
        return item;
      }

      name = item.name.text;
    }

    const next = updates.get(name) ?? reference(item.type);

    const member = create(
      ts.visitEachChild(item, (node) => (node === item.type ? next : node))
    );

    mergeDocs(member, [item]);

    return member;
  });

  // The combined index can be narrower than a local field, including the
  // implicit undefined of an optional field without exactOptionalPropertyTypes.
  if (updates.has(indexSignature) && members.length > 1) {
    const indexes = members.filter(ts.isIndexSignatureDeclaration);

    if (indexes.length) {
      const fields = members.filter(
        (member) => !ts.isIndexSignatureDeclaration(member)
      );

      return create(
        factory.createIntersectionTypeNode([
          create(factory.createTypeLiteralNode(fields)),
          create(factory.createTypeLiteralNode(indexes)),
        ])
      );
    }
  }

  return create(factory.createTypeLiteralNode(members));
}

// A tuple's numeric index is the union of its items. Align the positions
// before that union would distribute across independent tuple constraints.
export function sequenceProduct(
  direct: Direct,
  create: Create,
  intersect: (fields: FieldUse[]) => ts.TypeNode
) {
  const sequences: ReturnType<typeof elements<ts.TypeNode>>[] = [];
  let min = 0;
  let length = 0;
  let max = Number.POSITIVE_INFINITY;

  for (const [type, { owner }] of direct) {
    if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) {
      const sequence = elements(type, owner);
      sequences.push(sequence);
      min = Math.max(min, sequence.min);
      length = Math.max(length, sequence.prefix.length);

      if (!sequence.rest) {
        max = Math.min(max, sequence.prefix.length);
      }
    }
  }

  if (min > max) {
    return create(factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword));
  }

  function item(index: number) {
    const fields: FieldUse[] = [];

    for (const { prefix, rest, scope } of sequences) {
      const value = prefix[index] ?? rest;

      if (value) {
        fields.push({ owner: scope, value });
      }
    }

    return intersect(fields);
  }

  const prefix: ts.TypeNode[] = [];

  for (let i = 0; i < Math.min(length, max); i += 1) {
    const value = item(i);
    prefix.push(
      i < min ? value : create(factory.createOptionalTypeNode(value))
    );
  }

  if (!Number.isFinite(max)) {
    const tail = create(factory.createArrayTypeNode(item(length)));

    if (length === 0) {
      return tail;
    }

    prefix.push(create(factory.createRestTypeNode(tail)));
  }

  return create(factory.createTupleTypeNode(prefix));
}
