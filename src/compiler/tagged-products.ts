import * as ts from "typescript/ast";

import { factory } from "../typescript.ts";

interface Field {
  name: string;
  part: ts.TypeNode;
  values: Map<ts.TypeNode, number>;
}

interface TaggedGroup {
  part: ts.TypeNode;
  arms: Map<string, ts.TypeNode[]>;
}

interface Factors {
  tags: (part: ts.TypeNode) => Iterable<Field>;
  armReference: (part: ts.TypeNode, arm: ts.TypeNode) => ts.TypeNode;
  addTerm: (terms: Map<number, ts.TypeNode>, item: ts.TypeNode) => boolean;
}

// Fields present on exactly the same factors form one composite key.
function partitions(columns: Field[][]) {
  const parts = Map.groupBy(columns.flat(), ({ part }) => part);

  let distinct = 0;
  let diversity = 0;

  const groups = Array.from(parts, ([part, fields]) => {
    const values = fields[0]?.values;

    const arms = Map.groupBy(values?.keys() ?? [], (arm) =>
      fields.map((field) => field.values.get(arm)).join(",")
    );

    distinct += Number(arms.size === values?.size);
    diversity += arms.size - 1;

    return { part, arms };
  });

  // Preserve the order of joins already possible with distinct tags.
  return { groups, distinct, diversity: distinct > 1 ? 0 : diversity };
}

// A shared constant rules out no combinations. Keep the factors separate
// so their other fields can still be compacted independently.
function fixedTag(groups: TaggedGroup[]) {
  const tag = groups[0]?.arms.keys().next().value;

  return (
    tag !== undefined &&
    groups.every(({ arms }) => arms.size === 1 && arms.has(tag))
  );
}

function matchingArms(
  groups: TaggedGroup[],
  { addTerm, armReference }: Factors,
  create: (build: () => ts.TypeNode) => ts.TypeNode
) {
  const [smallest] = groups.toSorted((a, b) => a.arms.size - b.arms.size);
  const matches: ts.TypeNode[] = [];

  for (const tag of smallest?.arms.keys() ?? []) {
    if (!groups.every(({ arms }) => arms.has(tag))) {
      continue;
    }

    const terms = new Map<number, ts.TypeNode>();

    for (const { part, arms } of groups) {
      if (arms.size === 1) {
        addTerm(terms, armReference(part, part));
        continue;
      }

      const alternatives = arms.get(tag)?.map((arm) => armReference(part, arm));

      if (alternatives?.[0]) {
        const term =
          alternatives.length === 1
            ? alternatives[0]
            : create(() => factory.createUnionTypeNode(alternatives));

        addTerm(terms, term);
      }
    }

    matches.push(
      create(() => factory.createIntersectionTypeNode([...terms.values()]))
    );
  }

  return matches;
}

// Keep alternatives with the same required literal together. Only different
// values can be ruled out before TypeScript distributes the intersection.
export function taggedProduct(
  parts: readonly ts.TypeNode[],
  factors: Factors,
  register: (node: ts.TypeNode) => void,
  count: (amount: number) => void
) {
  const result = new Set(parts);
  const tags = result.values().flatMap(factors.tags);
  const fields = Map.groupBy(tags, ({ name }) => name);
  const index = new Map(parts.map((part, i) => [part, i]));

  const shared = Map.groupBy(
    fields.values().filter((group) => group.length > 1),
    (group) => group.map(({ part }) => index.get(part)).join(",")
  );

  const candidates = Array.from(shared.values(), partitions).toSorted(
    (a, b) => b.distinct - a.distinct || b.diversity - a.diversity
  );

  function create(build: () => ts.TypeNode) {
    count(1);
    const node = build();
    register(node);

    return node;
  }

  for (const { groups } of candidates) {
    const available = groups.filter(({ part }) => result.has(part));

    if (available.length < 2 || fixedTag(available)) {
      continue;
    }

    const matches = matchingArms(available, factors, create);

    if (!matches.length) {
      return [
        create(() => factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword)),
      ];
    }

    for (const { part } of available) {
      result.delete(part);
    }

    result.add(create(() => factory.createUnionTypeNode(matches)));
  }

  return result.size < parts.length ? [...result] : null;
}
