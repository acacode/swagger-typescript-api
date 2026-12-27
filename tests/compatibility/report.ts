import { invalidDocuments, pathRepairs } from "../corpus.ts";
import type { Result, Surface } from "./surface.ts";

export interface Sample {
  file: string;
  base: Result;
  head: Result;
  v13: Result;
}

const builds = ["base", "head", "v13"] as const;

type Build = (typeof builds)[number];

const comparisons = [
  ["base", "head"],
  ["v13", "head"],
  ["v13", "base"],
] as const;

function compare(before: Surface, after: Surface) {
  const left = before.operations;
  const right = after.operations;
  const names = new Set([...before.types.keys(), ...after.types.keys()]);
  const shared = [...left.keys()].filter((key) => right.has(key));

  return {
    added: [...right.keys()].filter((key) => !left.has(key)),
    removed: [...left.keys()].filter((key) => !right.has(key)),
    types: [...names].filter(
      (key) => before.types.get(key) !== after.types.get(key)
    ),
    signatures: shared.filter(
      (key) => left.get(key)?.signature !== right.get(key)?.signature
    ),
    serialization: shared.filter(
      (key) => left.get(key)?.serialization !== right.get(key)?.serialization
    ),
  };
}

const categories = [
  "added",
  "removed",
  "types",
  "signatures",
  "serialization",
] as const;

function display(value: string) {
  const escaped = value.replaceAll(/[\r\n\u0060|<>]/gu, " ").slice(0, 160);

  return `\`${escaped}\``;
}

function section(samples: Sample[], from: Build, to: Build) {
  const totals = {
    added: 0,
    removed: 0,
    types: 0,
    signatures: 0,
    serialization: 0,
  };

  const rows = [];
  let compared = 0;

  for (const sample of samples) {
    const before = sample[from];
    const after = sample[to];

    if ("code" in before || "code" in after) {
      continue;
    }

    compared += 1;
    const changes = compare(before, after);

    const counts = categories.map((category) => {
      const count = changes[category].length;
      totals[category] += count;

      return count;
    });

    if (counts.some((count) => count > 0)) {
      const examples = categories.flatMap((category) => {
        const keys = changes[category];

        if (!keys.length) {
          return [];
        }

        return [
          `**${category}** ${keys.slice(0, 2).map(display).join(", ")}${keys.length > 2 ? " …" : ""}`,
        ];
      });

      rows.push(
        `| ${display(sample.file)} | ${counts.join(" | ")} | ${examples.join("<br>")} |`
      );
    }
  }

  const label = `${from} → ${to}`;

  return {
    row: `| ${label} | ${compared} | ${categories.map((category) => totals[category]).join(" | ")} |`,
    details: [
      "<details>",
      `<summary>${label} · Changes by specification (${rows.length})</summary>`,
      "",
      "| Specification | Added | Removed | Types | Signatures | Serialization | Examples |",
      "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
      ...rows,
      "",
      "</details>",
      "",
    ],
  };
}

function expectedCode(file: string) {
  return pathRepairs.has(file) ? "INPUT_PARAMETER" : invalidDocuments.get(file);
}

function failing(sample: Sample) {
  return builds.some((key) => {
    const result = sample[key];

    if (!("code" in result)) {
      return false;
    }

    // A broken adapter must never look like a known generator rejection.
    return (
      result.code === "EXCEPTION" ||
      key === "v13" ||
      result.code !== expectedCode(sample.file)
    );
  });
}

const notes = new Map([
  [
    "fixtures/schemas/v2.0/adafruit.yaml",
    "Express-style :token becomes {token}.",
  ],
  [
    "fixtures/schemas/v3.0/tsoa-odd-types-3.json",
    "x-route is an extension and is skipped.",
  ],
  [
    "spec/binary-produces/schema.json",
    "Swagger basePath is included in hostless operation paths.",
  ],
  [
    "spec/binary-produces-base-path/schema.json",
    "The declared basePath also applies to paths already starting with /base.",
  ],
  ["spec/modular/schema.json", "A missing leading slash is restored."],
]);

export function report(samples: Sample[]) {
  const rejected = samples.filter((row) =>
    builds.some((key) => "code" in row[key])
  );

  const failures = rejected.filter(failing);
  const sections = comparisons.map(([from, to]) => section(samples, from, to));

  const lines = [
    "## Generated Fetch API",
    "",
    `${samples.length} common specifications, using the original files from the PR head without repairs. All builds use the default Fetch client. The reference release is v13.15.0. The two remote examples in spec/paths use local fixtures.`,
    "",
    "| Build | Generated | Errors |",
    "| --- | ---: | ---: |",
    ...builds.map((key) => {
      const errors = rejected.filter((row) => "code" in row[key]).length;

      return `| ${key} | ${samples.length - errors} | ${errors} |`;
    }),
    "",
    "| Comparison | Successful pairs | Added operations | Removed operations | Type changes | Signature changes | Serialization changes |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...sections.map(({ row }) => row),
    "",
    `### Generation errors (${failures.length} unexpected)`,
    "",
    "| Specification | base | head | v13 | Known diagnostic in v14 |",
    "| --- | --- | --- | --- | --- |",
    ...rejected.map((row) => {
      const codes = builds.map((key) => {
        const result = row[key];

        if (!("code" in result)) {
          return "OK";
        }

        const diagnostic = result.detail.startsWith(result.code)
          ? result.detail
          : `${result.code} ${result.detail}`;

        return display(diagnostic);
      });

      return `| ${display(row.file)} | ${codes.join(" | ")} | ${expectedCode(row.file) ?? "—"} |`;
    }),
    "",
    "Failed generations are excluded from pairwise operation counts. Changes from v13 are informational. The Fetch factory, input and result types, bigint conversion and explicit wire metadata change many signatures. Serialization compares parameter settings and emitted request and response descriptors.",
    "",
    ...samples.flatMap(({ file }) =>
      notes.has(file) ? [`- ${display(file)} ${notes.get(file)}`] : []
    ),
    "",
    "The api-comparison artifact contains the complete diffs and diagnostics. Review snapshot changes in the PR.",
    "",
    ...sections.flatMap(({ details }) => details),
  ];

  return { summary: lines.join("\n"), failures };
}

export function render(result: Result) {
  if ("code" in result) {
    return `ERROR ${result.code}\n${result.detail}\n`;
  }

  const lines = [];

  for (const [key, type] of [...result.types].toSorted(([a], [b]) =>
    a.localeCompare(b)
  )) {
    lines.push(`// ${key}`, type, "");
  }

  for (const [key, method] of [...result.operations].toSorted(([a], [b]) =>
    a.localeCompare(b)
  )) {
    lines.push(`// ${key}`, method.signature, method.serialization, "");
  }

  return lines.join("\n");
}
