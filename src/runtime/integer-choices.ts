export interface IntegerPath {
  exact?: bigint;
  fields?: Map<string, IntegerPath>;
}

type IntegerRepresentation = "number" | "bigint";

type IntegerProjection = bigint | { [key: string]: IntegerProjection };

function integerProjection(
  path: IntegerPath,
  assignment: ReadonlyMap<IntegerPath, IntegerRepresentation>
): IntegerProjection | undefined {
  if (!path.fields) {
    // Preserve independent int64 conversions even when the chosen arm
    // leaves a field open to either representation.
    return assignment.get(path) === "number" ? undefined : path.exact;
  }

  const fields: [string, IntegerProjection][] = [];

  for (const [key, child] of path.fields) {
    const result = integerProjection(child, assignment);

    if (result !== undefined) {
      fields.push([key, result]);
    }
  }

  return fields.length ? Object.fromEntries(fields) : undefined;
}

interface IntegerChoice {
  owner: IntegerBranch | null;
  options: IntegerBranch[];
  end: number;
}

interface IntegerDecision {
  index: number;
  end: number;
  resume: number;
  option: IntegerBranch;
  undo: IntegerPath[];
}

// One branch is a conjunction of numeric requirements and nested anyOf
// groups. Paths are shared across branches, assignments live only in solve.
export class IntegerBranch {
  private readonly requirements: [IntegerPath, IntegerRepresentation][] = [];
  private readonly choices: { path: IntegerPath; options: IntegerBranch[] }[] =
    [];

  requireBigInt(path: IntegerPath, value: bigint) {
    path.exact = value;
    this.requirements.push([path, "bigint"]);
  }

  requireNumber(path: IntegerPath) {
    this.requirements.push([path, "number"]);
  }

  anyOf(path: IntegerPath, options: IntegerBranch[]) {
    // An unrestricted match contributes no constraints. Its siblings have
    // already supplied their possible conversions to the shared paths.
    if (
      options.some((arm) => !arm.requirements.length && !arm.choices.length)
    ) {
      return;
    }

    // Preserve the normal anyOf preference for merging all exact fields.
    // Otherwise keep declaration order when several arms could work.
    const preferred = options.findIndex((arm) =>
      arm.requirements.every(
        ([field, type]) => type === "bigint" || field.exact === undefined
      )
    );

    if (preferred > 0) {
      options.unshift(...options.splice(preferred, 1));
    }

    this.choices.push({ path, options });
  }

  // An enclosing choice can constrain many items at once. Group by path,
  // visiting owners before their children even when both use the same path.
  private orderedChoices(root: IntegerPath) {
    const groups = new Map<IntegerPath, IntegerChoice[]>([
      [root, [{ owner: null, options: [this], end: 0 }]],
    ]);

    function collect(owner: IntegerBranch) {
      for (const { path, options } of owner.choices) {
        const group = groups.get(path) ?? [];
        group.push({ owner, options, end: 0 });
        groups.set(path, group);

        for (const option of options) {
          collect(option);
        }
      }
    }

    const result: IntegerChoice[] = [];

    function visit(path: IntegerPath) {
      const local = groups.get(path) ?? [];

      for (const choice of local) {
        result.push(choice);
      }

      for (const child of path.fields?.values() ?? []) {
        visit(child);
      }

      for (const choice of local) {
        choice.end = result.length;
      }
    }

    collect(this);
    visit(root);

    return result;
  }

  // Apply mandatory requirements before the choices, keeping groups at
  // the same path adjacent. A stack avoids recursion per array item.
  solve<T>(
    root: IntegerPath,
    charge: (work: number) => void,
    accept: (projection: IntegerProjection | undefined) => T | null
  ): T | null {
    const assignment = new Map<IntegerPath, IntegerRepresentation>();
    const stack: IntegerDecision[] = [];
    const choices = this.orderedChoices(root);
    const active = new Set<IntegerBranch>();
    let index = 0;
    let next = 0;
    let checked = false;

    function select(option: IntegerBranch, end: number) {
      const undo: IntegerPath[] = [];
      stack.push({ index, end, resume: next, option, undo });
      active.add(option);
      charge(1 + option.requirements.length);

      for (const [path, type] of option.requirements) {
        const present = assignment.get(path);

        if (present === undefined) {
          assignment.set(path, type);
          undo.push(path);
        } else if (present !== type) {
          return false;
        }
      }

      return true;
    }

    function backtrack() {
      for (let previous = stack.pop(); previous; previous = stack.pop()) {
        active.delete(previous.option);

        for (const path of previous.undo) {
          assignment.delete(path);
        }

        // Another item cannot fix a conflict below this path. Only a
        // failed whole-value check can depend on otherwise disjoint items.
        if (checked || index < previous.end) {
          return previous;
        }
      }

      return null;
    }

    for (;;) {
      let choice = choices[index];

      while (choice?.owner && !active.has(choice.owner)) {
        charge(1);
        index += 1;
        choice = choices[index];
      }

      if (!choice) {
        const result = accept(integerProjection(root, assignment));

        if (result !== null) {
          return result;
        }

        checked = true;
      }

      const option = choice?.options[next];
      next += 1;

      if (choice && option && select(option, choice.end)) {
        index += 1;
        next = 0;
        continue;
      }

      const previous = backtrack();

      if (!previous) {
        return null;
      }

      ({ index, resume: next } = previous);
    }
  }
}
