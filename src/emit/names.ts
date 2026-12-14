import type { Plugin } from "../api/contracts.ts";
import { pathKey } from "../api/paths.ts";
import { proposeName } from "../api/plugins.ts";
import { allocate, modelName } from "../compiler/names.ts";
import type { Operation } from "../ir.ts";

function camel(raw: string, fallback: string) {
  const name = modelName(raw, fallback);

  return name.charAt(0).toLowerCase() + name.slice(1);
}

export function groupOperations(
  operations: Operation[],
  plugins: readonly Plugin[]
) {
  const byGroup = new Map<string, Operation[]>();

  for (const op of operations) {
    const raw = op.tags[0] ?? op.path.split("/").find(Boolean) ?? "common";

    const group = byGroup.get(raw) ?? [];
    group.push(op);
    byGroup.set(raw, group);
  }

  const groupName = allocate(["__proto__", "then"]);
  const paths = new Set(["index", "runtime", "contracts"].map(pathKey));

  return [...byGroup.keys()].toSorted().map((raw) => {
    const members = byGroup.get(raw) ?? [];
    const [first] = members;

    if (!first) {
      throw new Error("Missing operation group");
    }

    const name = groupName(
      proposeName(plugins, {
        role: "group",
        suggested: camel(raw, "Group"),
        source: first.source,
      })
    );

    const unique = allocate(["__proto__", "then"]);

    const methods = members.map((op) => {
      const suggested = camel(
        op.operationId ?? `${op.method} ${op.path}`,
        "Operation"
      );

      const method = unique(
        proposeName(plugins, { role: "method", suggested, source: op.source })
      );

      return { op, method, hint: modelName(method, "Operation") };
    });

    const stem = /^(?:con|prn|aux|nul|com\d|lpt\d)$/iu.test(name)
      ? `group${name}`
      : name;

    let path = stem;

    let suffix = 1;

    while (paths.has(pathKey(path))) {
      path = stem + suffix;
      suffix += 1;
    }

    paths.add(pathKey(path));

    return { name, path, methods };
  });
}
