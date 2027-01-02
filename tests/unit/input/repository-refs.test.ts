import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { generate } from "../../../src/index.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { listen } from "../../http.ts";
import { success } from "../../support.ts";
import { read, withReference } from "./helpers.ts";

const access = { headers: { authorization: "private" } };
const source = (url: string) => ({ kind: "url", url }) as const;

const fixture = async (host: string, file: string) =>
  await readFile(join("tests/spec", `${host}-url-refs`, file), "utf-8");

const responseTypes = `
  type Data<T extends { body: unknown }, S> =
    Extract<Extract<T, { status: S }>["body"], { kind: "decoded" }> extends { data: infer D } ? D : never;
`;

const gitlab = "/gitlab/api/v4/projects/group%2Fproject/repository/files/";
const entry = `${gitlab}src%2Fmain%2Fresources%2Fopenapi%2Fschema.yaml/raw?ref=feature%2Ftest`;
const models = `${gitlab}src%2Fmain%2Fresources%2Fopenapi%2Fcommon%2Fresponses.yaml/raw?ref=feature%2Ftest`;

describe("repository file references", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["3.0.2", "3.1.2", "3.2.1"])(
    "rebuilds the GitLab file path and keeps the ref in %s",
    async (openapi) => {
      const seen: string[] = [];
      const sample = await fixture("gitlab", "schema.yaml");
      const schema = sample.replace("3.0.2", openapi);
      const responses = await fixture("gitlab", "common/responses.yaml");

      const files = new Map([
        [entry, schema],
        [models, responses],
      ]);

      const server = await listen((url, request) => {
        const path = url.pathname + url.search;
        seen.push(`${path} ${request.headers.authorization}`);
        const file = files.get(path);

        return file === undefined
          ? new Response(null, { status: 404 })
          : new Response(file);
      });

      const result = success(
        await generate({ source: source(new URL(entry, server).href) }, access)
      );

      expect(seen).toStrictEqual([`${entry} private`, `${models} private`]);
      await expect(
        consumerDiagnostics(
          result,
          `
        ${responseTypes}
        type Reply = Awaited<ReturnType<api.Client["memories"]["getMemory"]>>;
        type Ok = Assert<Equal<Data<Reply, 200>, api.MemorySegmentResponse[]>>;
        type Fail = Assert<Equal<Data<Reply, 404>, api.TestFooError>>;
        type Trace = Assert<Equal<Data<Reply, 404>["traceId"], string | undefined>>;
      `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it.each(["src%2Fmain", "src/main"])(
    "resolves %s without double encoding and respects explicit identifiers",
    async (prefix) => {
      const seen: string[] = [];

      const server = await listen((url) => {
        seen.push(url.pathname + url.search);

        return Response.json({ type: "integer" });
      });

      const schemas = {
        First: { $ref: "../other%20files/value.yaml" },
        Second: { $ref: "./common/responses.yaml?ref=stable" },
        Third: { $id: "/definitions/root", $ref: "./a.yaml" },
        Fourth: { $ref: "/absolute.yaml" },
      };

      await read({
        source: {
          kind: "document",
          baseUri: new URL(entry.replace("src%2Fmain", prefix), server).href,
          value: { openapi: "3.1.2", components: { schemas } },
        },
      });
      expect(seen).toStrictEqual([
        `${gitlab}src%2Fmain%2Fresources%2Fother%20files%2Fvalue.yaml/raw?ref=feature%2Ftest`,
        models.replace("feature%2Ftest", "stable"),
        "/definitions/a.yaml",
        "/absolute.yaml",
      ]);
    }
  );

  it.each([
    [
      "https://github.com/example/platform-api/blob/refs/heads/master",
      "refs/heads/master",
      "",
    ],
    [
      "https://www.github.com/example/platform-api/raw/refs/tags/v1",
      "refs/tags/v1",
      "",
    ],
    [
      "https://raw.githubusercontent.com/example/platform-api/main",
      "main",
      "?token=secret",
    ],
  ])(
    "reads GitHub files from the raw host for %s",
    async (url, branch, query) => {
      const raw = `https://raw.githubusercontent.com/example/platform-api/${branch}/src/main/resources/openapi`;

      const files = new Map([
        [`${raw}/schema.yaml${query}`, "schema.yaml"],
        [`${raw}/common/responses.yaml${query}`, "common/responses.yaml"],
      ]);

      const seen: [string, string | null][] = [];

      const spy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          const request = new Request(input, init);
          seen.push([request.url, request.headers.get("authorization")]);
          const file = files.get(request.url);

          return file === undefined
            ? new Response(null, { status: 404 })
            : new Response(await fixture("github", file));
        });

      const root = `${url}/src/main/resources/openapi/schema.yaml${query || "?raw=true"}`;
      const result = success(await generate({ source: source(root) }, access));
      expect(spy).toHaveBeenCalledTimes(2);
      expect(seen).toStrictEqual(
        [...files.keys()].map((path) => [path, query ? "private" : null])
      );
      await expect(
        consumerDiagnostics(
          result,
          `
      ${responseTypes}
      type Reply = Awaited<ReturnType<api.Client["projects"]["getProjectPath"]>>;
      type Ok = Assert<Equal<Data<Reply, 200>, api.ProjectPathResponse[]>>;
      type Fail = Assert<Equal<Data<Reply, 404>, api.GithubTestError>>;
      type Request = Assert<Equal<Data<Reply, 404>["requestId"], string | undefined>>;
    `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it("keeps GitHub headers and query parameters off an allowed remote origin", async () => {
    const raw =
      "https://raw.githubusercontent.com/example/api/main/openapi.yaml?token=secret";

    const schema = "https://schemas.example.com/entry.yaml";

    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(withReference(schema)))
      .mockResolvedValueOnce(Response.json({ type: "string" }));

    await read(
      { source: source(raw), references: "allow-list" },
      { ...access, origins: [new URL(schema).origin] }
    );

    const requests = spy.mock.calls.map(([input, init]) => {
      const request = new Request(input, init);

      return [request.url, request.headers.get("authorization")];
    });

    expect(requests).toStrictEqual([
      [raw, "private"],
      [schema, null],
    ]);
  });

  it.each([
    ["document", "./models.json"],
    ["same-source", "//other.example/model"],
    ["same-source", "file:///model"],
  ] as const)("keeps %s restrictions for %s", async (references, ref) => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json(withReference(ref)));

    await expect(
      read(
        {
          source: source("https://github.com/example/api/blob/main/root.json"),
          references,
        },
        access
      )
    ).rejects.toMatchObject({ code: "REF_DENIED" });
    expect(spy).toHaveBeenCalledOnce();
  });
});
