import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { compileExample } from "../consumer.ts";
import {
  annotate,
  assertClean,
  checkProject,
  checkSource,
} from "../diagnostics.ts";
import { temporaryDirectory } from "../temporary.ts";

const fixture = "const x: string = 1;";
const wrong = "const /*TS2322*/x/*end*/: string = 1;";

async function check(example: string) {
  const directory = await temporaryDirectory();
  const file = join(directory, "consumer.ts");
  assertClean(await checkSource(file, example, { noEmit: true }));
}

describe("TypeScript consumer diagnostics", () => {
  it("checks every range after non-ASCII text and CRLF in the unmarked source", async () => {
    await expect(
      check(
        `const title = "猫😀";\r\nconst pair: string[] = [/*TS2322*/1/*end*/, /*TS2322*/1/*end*/];`
      )
    ).resolves.toBeUndefined();
  });

  it.each([
    ["no error", 'const /*TS2322*/x/*end*/: string = "ok";'],
    ["different code", "const /*TS2741*/x/*end*/: string = 1;"],
    ["different start", "const /*TS2322*/ x/*end*/: string = 1;"],
    ["different end", "const /*TS2322*/x:/*end*/ string = 1;"],
    [
      "missing second error",
      'const a: string[] = [/*TS2322*/1/*end*/, /*TS2322*/"ok"/*end*/];',
    ],
    ["wrong element", 'const a: string[] = [1, /*TS2322*/"ok"/*end*/];'],
  ])("rejects a mismatch with %s", async (_label, example) => {
    await expect(check(example)).rejects.toThrow(
      /Missing TS(?:2322|2741) in const/u
    );
  });

  it("reports a second error beside an expected one", async () => {
    const file = join(await temporaryDirectory(), "consumer.ts");
    await expect(
      checkSource(file, "const a: string[] = [/*TS2322*/1/*end*/, 1];", {
        noEmit: true,
      })
    ).rejects.toThrow("TS2322 in const a");
  });

  it("compiles the original text without diagnostic markers", async () => {
    const file = join(await temporaryDirectory(), "consumer.ts");
    await expect(
      checkSource(file, wrong, { noEmit: true })
    ).resolves.toStrictEqual([]);
    await expect(readFile(file, "utf-8")).resolves.toBe(fixture);
  });

  it.each(["1", "absent", ""])(
    "requires an unambiguous span for %j",
    (span) => {
      expect(() => annotate("[1, 1]", [2322, span])).toThrow("Expected one");
    }
  );

  it("does not count an unrelated spelling mistake as a rejection", async () => {
    const directory = await temporaryDirectory();
    await writeFile(
      join(directory, "index.ts"),
      "export function upload(file: Blob) {}"
    );
    await expect(
      compileExample(directory, 'api.uplaod(/*TS2345*/"bad"/*end*/);')
    ).rejects.toThrow(/Missing TS2345.*api\.uplaod[\s\S]+TS2551/u);
  });

  it("keeps a matching error in another file separate", async () => {
    const directory = await temporaryDirectory();
    const external = join(directory, "other.ts");
    await writeFile(external, fixture);
    const valid = wrong.replace("= 1", '= "ok"');

    await expect(
      checkSource(join(directory, "consumer.ts"), valid, { noEmit: true }, [
        external,
      ])
    ).rejects.toThrow(/Missing TS2322[\s\S]+other\.ts/u);
  });

  it("does not accept syntax errors as semantic diagnostics", async () => {
    await expect(check("const x = /*TS1109*/;/*end*/")).rejects.toThrow(
      /Missing TS1109[\s\S]+TS1109 in const/u
    );
  });

  it("checks the consumer and extra files outside the configured project roots", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "consumer.ts");
    const extra = join(directory, "extra.d.ts");
    await writeFile(join(directory, "tsconfig.json"), '{"files":["main.ts"]}');
    await writeFile(join(directory, "main.ts"), "export {};");
    await writeFile(extra, "declare const fromExtra: string;");
    await expect(
      checkSource(
        file,
        "const /*TS2322*/x/*end*/: number = fromExtra;",
        undefined,
        [extra]
      )
    ).resolves.toStrictEqual([]);
  });

  it.each([
    "const /*TS2322*/x = 1",
    "const x/*end*/ = 1",
    "const /*TS2322*//*end*/x = 1",
    "const /*TS2322*//*TS2322*/x/*end*//*end*/ = 1",
  ])("rejects malformed expectations in %s", async (example) => {
    await expect(check(example)).rejects.toThrow("Malformed diagnostic range");
  });

  it("surfaces project configuration errors and removes the rejected example", async () => {
    const directory = await temporaryDirectory();
    await writeFile(
      join(directory, "tsconfig.json"),
      '{"compilerOptions":{"typo":true}}'
    );
    await expect(checkProject(directory, wrong)).rejects.toThrow("TS5023");
    await expect(
      readFile(join(directory, "negative.ts"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["//", "expect-error"],
    ["///", "ignore"],
    ["/*", "nocheck"],
  ])("rejects a suppression in a %s comment", async (prefix, name) => {
    const comment = `${prefix} @ts-${name} ${prefix === "/*" ? "*/" : ""}`;
    await expect(check(`${comment}\n${fixture}`)).rejects.toThrow(
      "must not suppress diagnostics"
    );
  });
});
