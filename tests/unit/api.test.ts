import {
  mkdir,
  readdir,
  readFile,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { format } from "oxfmt";
import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { contents, doc, petApi, pets, success } from "../support.ts";
import { temporaryDirectory } from "../temporary.ts";
import { javascript } from "./javascript.ts";

const files = (...paths: string[]): Sta.Success => ({
  ok: true,
  diagnostics: [],
  files: paths.map((path) => ({ path, content: path })),
});

function unreadableError() {
  return Object.defineProperty(new Error("Original failure"), "message", {
    get() {
      throw new Error("Could not format this error");
    },
  });
}

const messageDeclaration = async (description: string) => {
  const source = doc({
    openapi: "3.1.0",
    paths: {},
    components: { schemas: { Message: { type: "string", description } } },
  });

  const result = await Sta.generate({ source, client: false });

  return contents(success(result), "index.ts");
};

describe("Public API", () => {
  it.each([true, false])(
    "formats generated TypeScript with Oxfmt defaults (client: %s)",
    async (client) => {
      const result = await pets({ client });

      await Promise.all(
        result.files.map(async ({ path, content }) => {
          const { code } = await format(path, content);
          expect(content).toBe(code);
        })
      );
    }
  );

  it("program views are immutable, transformations are ordered and proposals stop at the first match", async () => {
    const first: Sta.Plugin = {
      name: "first",
      transformOperation: (op) => {
        expect(Object.isFrozen(op.source)).toBeTruthy();
        expect(Object.isFrozen(op.parameters)).toBeTruthy();

        return op.method === "put" ? { operationId: "save" } : null;
      },
      proposeName: (symbol) =>
        symbol.role === "method" ? "persist" : undefined,
      mapScalar: (scalar) =>
        scalar.type === "integer"
          ? { from: "@app/ids", name: "Pet" }
          : undefined,
    };

    const result = await pets({
      plugins: [
        first,
        {
          name: "second",
          transformOperation: (op) => {
            expect(op.operationId).toBe("save");

            return { tags: ["public"] };
          },
          proposeName: (symbol) =>
            symbol.role === "method" ? "ignored" : undefined,
          emitExtra: (view) => {
            expect(Object.isFrozen(view.files[0])).toBeTruthy();

            return [
              {
                path: "custom/operations.txt",
                content: view.operations.map((op) => op.operationId).join(","),
              },
            ];
          },
        },
      ],
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const client = api.createClient();
      const reply: Promise<api.PersistResult> = client.public.persist({path:{id:"pet"}});
      // The scalar plugin changes the integer ID to an external type.
      client.public.persist({path:{/*TS2322*/id/*end*/:1}});
      // The first plugin removed the other methods.
      client./*TS2339*/pets/*end*/.listPets();
    `,
      'declare module "@app/ids" { export type Pet = string; }'
    );

    expect(issues).toStrictEqual([]);
    expect(contents(result, "custom/operations.txt")).toBe("save");
  });

  it("exports contracts and the client together even when a tag is named index (#523)", async () => {
    const source = doc({
      openapi: "3.1.0",
      paths: {
        "/pets": {
          get: { ...petApi.paths["/pets"].get, tags: ["index"] },
        },
      },
      components: petApi.components,
    });

    const result = success(await Sta.generate({ source }));

    const issues = await consumerDiagnostics(
      result,
      `
      const state: api.Status = api.Status.Ok;
      const client: api.Client = api.createClient();
      const reply: Promise<api.ListPetsResult> = client.index.listPets();
      type Pet = Assert<Equal<api.Pet["id"], number>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps both operation groups when tags have equivalent Unicode spellings", async () => {
    const source = doc({
      openapi: "3.1.0",
      paths: {
        "/menu": { get: { operationId: "menu", tags: ["Café"] } },
        "/hours": { get: { operationId: "hours", tags: ["Cafe\u0301"] } },
      },
    });

    const result = success(await Sta.generate({ source }));

    const issues = await consumerDiagnostics(
      result,
      `
      const client = api.createClient();
      client.café.menu();
      client.cafe\u0301.hours();
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("shortens only the filenames of groups that exceed the byte limit", async () => {
    const prefix = "a".repeat(252);
    const slug = encodeURIComponent("水".repeat(43));

    const source = doc({
      openapi: "3.1.0",
      paths: {
        "/first": { get: { operationId: "first", tags: [`${prefix}a`] } },
        "/second": { get: { operationId: "second", tags: [`${prefix}b`] } },
        "/boundary": { get: { operationId: "boundary", tags: [prefix] } },
        "/tag": { get: { operationId: "unicode", tags: ["水".repeat(85)] } },
        "/group": { get: { operationId: "short" } },
        [`/${slug}`]: { get: { operationId: "encoded" } },
      },
    });

    const result = success(await Sta.generate({ source }));
    const paths = result.files.map(({ path }) => path);

    expect(paths).toContain(`${prefix}.ts`);
    expect(paths).toContain("group.ts");
    expect(paths.every((path) => Buffer.byteLength(path) <= 255)).toBeTruthy();

    const issues = await consumerDiagnostics(
      result,
      `
        const client = api.createClient();
        client.${prefix}a.first();
        client.${prefix}b.second();
        client.${prefix}.boundary();
        client.group.short();
        client.${"水".repeat(85)}.unicode();
        client.e6B0B4${"E6B0B4".repeat(42)}.encoded();
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("reserves generated suffixes when Unicode operation names collide", async () => {
    const names = ["get__水", "get-水", "get水1", "get水11", "get.水"];

    const paths = Object.fromEntries(
      names.map((operationId, index) => [
        `/pets/${index}`,
        { get: { operationId } },
      ])
    );

    const result = await pets({ source: doc({ openapi: "3.1.0", paths }) });

    const issues = await consumerDiagnostics(
      result,
      `
      type Methods = keyof ReturnType<typeof api.createClient>["pets"];
      type Names = Assert<Equal<Methods, "get水" | "get水1" | "get水11" | "get水111" | "get水2">>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps byte strings and separates PATCH input from the response (#1841, #468, #667)", async () => {
    const content = {
      "application/json": { schema: { $ref: "#/components/schemas/User" } },
    };

    const source = doc({
      openapi: "3.0.3",
      components: {
        schemas: {
          User: {
            type: "object",
            required: ["id", "password", "rowVersion"],
            properties: {
              id: { type: "integer", readOnly: true },
              password: { type: "string", writeOnly: true },
              rowVersion: { type: "string", format: "byte" },
            },
          },
        },
      },
      paths: {
        "/user": {
          patch: {
            operationId: "updateUser",
            requestBody: { required: true, content },
            responses: { "200": { description: "Updated", content } },
          },
        },
      },
    });

    const result = success(await Sta.generate({ source }));

    const issues = await consumerDiagnostics(
      result,
      `
      type Body = api.UpdateUserInput["body"];
      type Response = Extract<api.UpdateUserResult, {match: "200"}>;
      type Data = Extract<Response["body"], {kind: "decoded"}>["data"];
      type Input = Assert<Equal<Body, {password: string; rowVersion: string}>>;
      type Output = Assert<Equal<Data, {id: number; rowVersion: string}>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps the plugin name and operation location when reading an error message fails", async () => {
    const result = await Sta.generate({
      source: doc(petApi),
      plugins: [
        {
          name: "custom",
          transformOperation() {
            throw unreadableError();
          },
        },
      ],
    });

    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.code).toBe("PLUGIN_ERROR");
    expect(diagnostic?.message).toContain("custom");
    expect(diagnostic?.source?.pointer).toContain("/paths/");
    expect(result).not.toHaveProperty("files");
  });

  it("returns a diagnostic when an input error has no readable message", async () => {
    const result = await Sta.generate({
      get source(): Sta.Source {
        throw unreadableError();
      },
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [{ code: "GENERATION_ERROR", message: "Generation failed" }],
    });
  });

  it.each([
    ["bad source", "bad source"],
    [false, "false"],
    [0, "0"],
    ["", ""],
    [null, "Generation failed"],
    [undefined, "Generation failed"],
    [{ toString: null }, "Generation failed"],
  ])(
    "reports the value thrown by a source getter (%j)",
    async (cause: unknown, message) => {
      const result = await Sta.generate({
        get source(): Sta.Source {
          throw cause;
        },
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "GENERATION_ERROR", message }],
      });
    }
  );

  it("preserves the write report even when a cause has no readable message", async () => {
    const cause = unreadableError();

    let failure: unknown;

    try {
      await Sta.write(files("item.ts"), {
        get directory(): string {
          throw cause;
        },
      });
    } catch (error) {
      failure = error;
    }

    if (!(failure instanceof Sta.WriteError)) {
      throw new TypeError("Expected a write error");
    }

    expect(failure.cause).toBe(cause);
    expect(failure.report).toStrictEqual({ written: [], removed: [] });
  });

  it("broken plugins cannot publish partial results", async () => {
    for (const plugin of [
      { mapScalar: false },
      { proposeName: () => "bad; call()" },
      { transformOperation: () => {} },
      { emitExtra: () => [{ path: "INDEX.TS", content: "" }] },
      { emitExtra: () => [{ path: "../bad", content: "" }] },
      { emitExtra: () => [{ path: "C:/bad", content: "" }] },
      { emitExtra: () => [{ path: "index.ts/child", content: "" }] },
      { emitExtra: () => [{ path: ".sta-manifest.json", content: "" }] },
      { emitExtra: () => [{ path: ".ſta-lock", content: "" }] },
      {
        emitExtra: () => {
          throw new Error("oops");
        },
      },
    ]) {
      const config = {
        source: doc(petApi),
        plugins: [{ name: "broken", ...plugin }],
      };

      const result = await javascript.generate(config);
      expect(result).toMatchObject({ ok: false });
      expect(result).not.toHaveProperty("files");
      expect(result.diagnostics.at(-1)?.message).toContain("broken");
    }
  });

  it.each([
    [{ httpClientType: "fetch" }, "Remove the transport selector"],
    [{ axios: true }, "Fetch is built in"],
    [{ enumStyle: "invalid" }, "Expected enumStyle to be one of"],
    [{ hooks: {} }, "Unknown generation option hooks"],
    [{ layout: "single" }, "Unknown generation option layout"],
    [{ name: "Api" }, "Unknown generation option name"],
    [{ format: false }, "Unknown generation option format"],
    [{ groupBy: { pathSegment: 0 } }, "Unknown generation option groupBy"],
    [{ target: "js" }, "Unknown generation option target"],
    [{ plugins: [{ name: " " }] }, "Every plugin needs a name."],
    [
      { source: { ...doc(petApi), url: "https://example.test" } },
      "Unknown source option url",
    ],
    [{ source: { kind: "document" } }, "Invalid source"],
    [{ source: { kind: "file", path: "api\uDFFF.json" } }, "Invalid source"],
    [
      { plugins: [{ name: "example", emitExtra: 42 }] },
      "Invalid emitExtra hook on plugin example",
    ],
  ])("explains invalid options %j", async (changes, message) => {
    const result = await javascript.generate({
      source: doc(petApi),
      ...changes,
    });

    expect(result.ok).toBeFalsy();
    expect(result.diagnostics[0]?.code).toBe("INVALID_OPTION");
    expect(result.diagnostics[0]?.message).toContain(message);
    expect(result).not.toHaveProperty("files");
  });

  it("validates the same source object that it reads", async () => {
    let reads = 0;

    const result = await javascript.generate({
      get source() {
        reads += 1;

        return reads === 1 ? doc(petApi) : { kind: "document" };
      },
    });

    expect(result.ok).toBeTruthy();
    expect(reads).toBe(1);
  });

  it("requires an own document value even when the prototype provides one", async () => {
    const source = { kind: "document" };
    Object.setPrototypeOf(source, { value: petApi });
    const result = await javascript.generate({ source });
    expect(result.diagnostics[0]?.code).toBe("INVALID_OPTION");
  });

  it("rejects invalid source access before trying to read a file", async () => {
    const result = await Sta.generate(
      { source: { kind: "file", path: "missing.yaml" } },
      { roots: [""] }
    );

    expect(result.diagnostics[0]).toMatchObject({
      code: "INVALID_OPTION",
      message: "Expected a list of roots or origins",
    });
  });

  it("checks header syntax before reading any source", async () => {
    const result = await Sta.generate(
      { source: { kind: "file", path: "missing.yaml" } },
      { headers: { "invalid name": "value" } }
    );

    expect(result.diagnostics[0]).toMatchObject({
      code: "INVALID_OPTION",
      message: "Invalid source headers",
    });
  });

  it.each([
    [{ kind: "file", path: "" }, {}],
    [doc(petApi), { roots: [""] }],
  ] as const)(
    "honours cancellation before validating options (%#)",
    async (source, access) => {
      const result = await Sta.generate(
        { source },
        { ...access, signal: AbortSignal.abort() }
      );

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "ABORTED", message: "Generation cancelled" }],
      });
    }
  );

  it("reads the caller's signal once even when access has unknown keys", async () => {
    let reads = 0;

    const access = {
      get signal() {
        reads += 1;

        return reads === 1 ? new AbortController().signal : AbortSignal.abort();
      },
      extra: true,
    };

    const result = await Sta.generate({ source: doc(petApi) }, access);
    expect(reads).toBe(1);
    expect(result.diagnostics[0]?.code).toBe("INVALID_OPTION");
    expect(result.diagnostics[0]?.message).toContain(
      "Unknown access option extra"
    );
  });

  it("rejects a forged signal before checking cancellation", async () => {
    const signal = { aborted: true };
    Object.setPrototypeOf(signal, AbortSignal.prototype);
    const access: Sta.SourceAccess = {};
    Object.defineProperty(access, "signal", { value: signal });

    const result = await Sta.generate({ source: doc(petApi) }, access);
    expect(result.diagnostics[0]?.code).toBe("INVALID_OPTION");
  });

  it("honours cancellation when an access getter throws", async () => {
    const controller = new AbortController();

    const result = await Sta.generate(
      { source: doc(petApi) },
      {
        signal: controller.signal,
        get headers(): Headers {
          controller.abort();
          throw new Error("unreadable headers");
        },
      }
    );

    expect(result.diagnostics[0]?.code).toBe("ABORTED");
  });

  it("detects cancellation even if the aborted getter throws", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    Object.defineProperty(signal, "aborted", {
      get() {
        throw new Error("unreadable flag");
      },
    });

    const source: Sta.Source = { kind: "file", path: "" };
    const active = await Sta.generate({ source }, { signal });
    expect(active.diagnostics[0]?.code).toBe("INVALID_OPTION");

    controller.abort();
    const cancelled = await Sta.generate({ source }, { signal });
    expect(cancelled.diagnostics[0]?.code).toBe("ABORTED");
  });

  it("reports generation option errors before reading headers", async () => {
    const result = await Sta.generate(
      { source: { kind: "file", path: "" } },
      {
        get headers(): Headers {
          throw new Error("unreadable headers");
        },
      }
    );

    expect(result.diagnostics[0]?.code).toBe("INVALID_OPTION");
  });

  it("discards files when the last plugin cancels generation", async () => {
    const controller = new AbortController();

    const plugin: Sta.Plugin = {
      name: "stop",
      emitExtra() {
        controller.abort();

        return [{ path: "extra.txt", content: "extra" }];
      },
    };

    const result = await Sta.generate(
      { source: doc(petApi), plugins: [plugin] },
      { signal: controller.signal }
    );

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [{ code: "ABORTED" }],
    });
    expect(result).not.toHaveProperty("files");
  });

  it("rejects malformed generation results before creating output files", async () => {
    const directory = await temporaryDirectory();

    for (const invalid of [
      { ...files("Api.ts"), ok: "false" },
      { ...files("Api.ts"), files: [{ path: "Api.ts", content: 0 }] },
    ]) {
      await expect(javascript.write(invalid, { directory })).rejects.toThrow(
        "Expected a successful generation"
      );
    }

    await expect(readFile(join(directory, "Api.ts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("checks ownership and hashes for files named __proto__", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await Sta.write(files("__proto__"), options);
    const report = await Sta.write(files("Api.ts"), options);
    expect(report.removed).toStrictEqual(["__proto__"]);

    await writeFile(
      join(directory, ".sta-manifest.json"),
      '{"version":1,"files":{"__proto__":"bad"}}'
    );
    await expect(Sta.write(files("other.ts"), options)).rejects.toThrow(
      "Invalid manifest hash"
    );
  });

  it.each([
    ["petStore.ts", "petstore.ts"],
    ["café.ts", "cafe\u0301.ts"],
  ])(
    "cleans up an unchanged alias when renaming %s to %s",
    async (before, after) => {
      const directory = await temporaryDirectory();
      const options = { directory, clean: true };
      await Sta.write(files(before), options);
      await expect(
        Sta.write(files(after), { directory })
      ).rejects.toBeInstanceOf(Sta.WriteError);

      const report = await Sta.write(files(after), options);
      expect(report).toStrictEqual({ written: [after], removed: [before] });
      const names = await readdir(directory);
      expect(names.filter((name) => name.endsWith(".ts"))).toStrictEqual([
        after,
      ]);
      await expect(readFile(join(directory, after), "utf-8")).resolves.toBe(
        after
      );
      await expect(Sta.write(files(after), options)).resolves.toStrictEqual({
        written: [after],
        removed: [],
      });
    }
  );

  it("tracks the new spelling after a case-only rename during clean", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await Sta.write(files("Pet.ts"), options);

    await expect(Sta.write(files("pet.ts"), options)).resolves.toStrictEqual({
      written: ["pet.ts"],
      removed: ["Pet.ts"],
    });

    const names = await readdir(directory);
    expect(names).toContain("pet.ts");
    expect(names).not.toContain("Pet.ts");
    await expect(readFile(join(directory, "pet.ts"), "utf-8")).resolves.toBe(
      "pet.ts"
    );
    await expect(Sta.write(files("dog.ts"), options)).resolves.toStrictEqual({
      written: ["dog.ts"],
      removed: ["pet.ts"],
    });
  });

  it("preserves a manually written destination in a case-only rename", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await Sta.write(files("Pet.ts"), options);
    await writeFile(join(directory, "pet.ts"), "handmade");
    await expect(Sta.write(files("pet.ts"), options)).rejects.toBeInstanceOf(
      Sta.WriteError
    );
    await expect(readFile(join(directory, "pet.ts"), "utf-8")).resolves.toBe(
      "handmade"
    );
  });

  it.each([
    ["ς.ts", "σ.ts"],
    ["\u1FB3\u0301.ts", "\u1FB4.ts"],
  ])("preserves unowned %s when generating %s", async (before, after) => {
    const directory = await temporaryDirectory();
    const original = join(directory, before);
    await writeFile(original, "handmade");
    await expect(
      Sta.write(files(after), { directory, clean: true })
    ).rejects.toBeInstanceOf(Sta.WriteError);
    await expect(readFile(original, "utf-8")).resolves.toBe("handmade");
  });

  it("allows a missing stale spelling during clean", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await Sta.write(files("Pet.ts"), options);
    await unlink(join(directory, "Pet.ts"));
    await expect(Sta.write(files("pet.ts"), options)).resolves.toStrictEqual({
      written: ["pet.ts"],
      removed: [],
    });
  });

  it("writing validates ownership of the entire set and removes only obsolete unchanged files", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };

    const read = async (name: string) =>
      await readFile(join(directory, name), "utf-8");

    await Sta.write(files("a.ts", "nested/b.ts", "c.ts"), options);
    await writeFile(join(directory, "a.ts"), "my changes");
    await writeFile(join(directory, "mine.txt"), "handmade");

    for (const path of ["a.ts", "mine.txt", "../evil", "A.ts"]) {
      const write = Sta.write(files("new.ts", path), options);
      await expect(write).rejects.toBeInstanceOf(Sta.WriteError);
      await expect(read("new.ts")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(read("c.ts")).resolves.toBe("c.ts");
    }

    await Sta.write(files("d.ts"), { directory });
    const report = await Sta.write(files("d.ts"), options);
    expect(report.removed.toSorted()).toStrictEqual(["c.ts", "nested/b.ts"]);
    await expect(read("a.ts")).resolves.toBe("my changes");
    await expect(read("mine.txt")).resolves.toBe("handmade");
  });

  it("rejects linked output paths and serialises concurrent writers", async () => {
    const dir = await temporaryDirectory();
    const directory = join(dir, "out");
    await mkdir(directory);
    await symlink(dir, join(directory, "link"), "dir");
    await expect(
      Sta.write(files("link/a.ts"), { directory })
    ).rejects.toBeInstanceOf(Sta.WriteError);

    const outputs = ["a.ts", "b.ts", "c.ts"];

    const reports = await Promise.all(
      outputs.map(
        async (path) => await Sta.write(files(path), { directory, clean: true })
      )
    );

    const removed = reports.flatMap((report) => report.removed);
    expect(removed).toHaveLength(2);

    const names = await readdir(directory);
    const remaining = names.filter((path) => path.endsWith(".ts"));
    expect(remaining).toHaveLength(1);
    expect(remaining).toStrictEqual(
      outputs.filter((path) => !removed.includes(path))
    );

    const final = await Sta.write(files(), { directory, clean: true });
    expect(final.removed).toStrictEqual(remaining);
  });

  it("malformed document sections fail before any files can be written", async () => {
    for (const invalid of [
      { paths: [] },
      { components: { schemas: 42 } },
      { paths: null },
      { components: "wrong" },
    ]) {
      const result = await Sta.generate({
        source: doc({ openapi: "3.1.0", ...invalid }),
      });

      expect(result).toMatchObject({ ok: false });
      expect(result.diagnostics[0]?.code).toBe("INPUT_SHAPE");
      expect(result).not.toHaveProperty("files");
    }
  });

  it("retains a usable empty client when plugins remove every operation", async () => {
    const result = await pets({
      plugins: [{ name: "empty", transformOperation: () => null }],
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const options: api.ClientOptions = {};
      const client = api.createClient(options);
      type Empty = Assert<Equal<keyof typeof client, never>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("parallel generations keep type comments separate", async () => {
    const [first, second] = await Promise.all([
      messageDeclaration("First message"),
      messageDeclaration("Second message"),
    ]);

    expect(first).toContain("First message");
    expect(first).not.toContain("Second message");
    expect(second).toContain("Second message");
    expect(second).not.toContain("First message");
  });
});
