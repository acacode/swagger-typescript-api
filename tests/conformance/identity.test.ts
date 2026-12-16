import { assert, describe, expect, it, onTestFinished, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type {
  ClientOptions,
  SecurityContext,
} from "../../src/runtime/types.ts";
import openapi32 from "../../vendor/openapi/3.2.json" with { type: "json" };
import { useJsonSchemaRs, validateBatch } from "../property/jsonschema-rs.ts";
import { validateBase } from "../property/schema-base.ts";
import { checkedModules } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

const baseUri = "https://source.example.test/retrieved/source.json";

const remote = new Map([
  ["https://source.example.test/retrieved/Device", "Retrieved"],
  ["https://source.example.test/logical/Device", "Logical"],
]);

const names = {
  Name: "Device",
  Alias: "Alias",
  Relative: "./Device",
  Canonical: "./Device",
};

const flows = [
  "Minimal",
  "Advertised",
  "NoDevice",
  "NoToken",
  "NoScopes",
  "HttpDevice",
  "HttpToken",
  "HttpRefresh",
  "HttpMetadata",
] as const;

type Flow = (typeof flows)[number];

const scopes = { read: "List jobs", write: "Manage jobs" };

function declaration(flow: Flow, origin: string) {
  const url = (insecure: Flow, name: string) =>
    `${flow === insecure ? "http://auth.example.test" : origin}/${name}`;

  return {
    type: "oauth2",
    ...(flow === "Advertised" && { deprecated: true }),
    ...((flow === "Advertised" || flow === "HttpMetadata") && {
      oauth2MetadataUrl: url("HttpMetadata", "metadata"),
    }),
    flows: {
      deviceAuthorization: {
        ...(flow !== "NoDevice" && {
          deviceAuthorizationUrl: url("HttpDevice", "device"),
        }),
        ...(flow !== "NoToken" && { tokenUrl: url("HttpToken", "token") }),
        ...(flow !== "NoScopes" && { scopes }),
        ...((flow === "Advertised" || flow === "HttpRefresh") && {
          refreshUrl: url("HttpRefresh", "refresh"),
        }),
      },
    },
  };
}

function document(
  reference: string,
  requirement: string,
  flow: Flow,
  key: string
) {
  const securitySchemes = {
    Device: declaration(key === "./Device" ? "Minimal" : flow, "Entry"),
    Alias: {
      $ref: "#/components/securitySchemes/Device",
      description: "For devices",
    },
    Ignored: { type: "http", scheme: "bearer" },
  };

  const get = {
    operationId: "list",
    responses: { 204: { description: "Done" } },
    ...(requirement !== "Inherit" && {
      security: requirement === "Clear" ? [] : [{ [key]: ["write"] }],
    }),
  };

  return {
    openapi: "3.2.1",
    info: { title: "Jobs", version: "1" },
    ...(reference !== "Relative" && { $self: "/logical/catalog" }),
    components: { securitySchemes },
    security:
      requirement === "Replace" ? [{ Ignored: [] }] : [{ [key]: ["read"] }],
    paths: { "/jobs": { get } },
  };
}

const fields = new Map([
  ["/flows/deviceAuthorization/deviceAuthorizationUrl", "Device"],
  ["/flows/deviceAuthorization/tokenUrl", "Token"],
  ["/flows/deviceAuthorization/scopes", "Scopes"],
  ["/flows/deviceAuthorization/refreshUrl", "Refresh"],
  ["/oauth2MetadataUrl", "Metadata"],
]);

function invalid(diagnostics: Sta.Generation["diagnostics"]) {
  assert.lengthOf(diagnostics, 1);
  const [error] = diagnostics;
  assert.isDefined(error);
  assert.strictEqual(error.code, "INPUT_SECURITY");
  assert.strictEqual(error.severity, "error");
  assert.isDefined(error.source);
  const { uri, pointer } = error.source;
  const origin = uri === baseUri ? "Entry" : remote.get(uri);
  const prefix = uri === baseUri ? "/components/securitySchemes/Device" : "";
  assert.isDefined(origin, uri);
  assert.isTrue(pointer.startsWith(prefix), pointer);
  const field = fields.get(pointer.slice(prefix.length));
  assert.isDefined(field, pointer);

  return { Invalid: [origin, field] };
}

const keys = new Map([
  ["Device", "Direct"],
  ["Alias", "Indirect"],
  ["./Device", "Uri"],
]);

const secure = "https://api.example.test/v1/";

function observe(context: SecurityContext) {
  assert.strictEqual(context.operationId, "list");
  assert.strictEqual(context.method, "GET");
  assert.strictEqual(context.url.href, `${secure}jobs`);
  const [name] = Object.keys(context.securitySchemes ?? {});
  assert.isDefined(name);
  const key = keys.get(name);
  assert.isDefined(key, name);
  const read = context.security[0]?.[name]?.[0] === "read";
  assert.deepStrictEqual(context.security, [
    { [name]: [read ? "read" : "write"] },
  ]);

  const scheme = context.securitySchemes?.[name];
  assert(scheme?.type === "oauth2");
  const device = scheme.flows.deviceAuthorization;
  assert.isDefined(device);

  const origin = new URL(device.deviceAuthorizationUrl).pathname
    .split("/")
    .at(-2);

  const advertised = scheme.oauth2MetadataUrl !== undefined;
  const base = `${secure}${origin}/`;
  assert.deepStrictEqual(context.securitySchemes, {
    [name]: {
      type: "oauth2",
      deprecated: advertised,
      ...(name === "Alias" && { description: "For devices" }),
      ...(advertised && { oauth2MetadataUrl: `${base}metadata` }),
      flows: {
        deviceAuthorization: {
          deviceAuthorizationUrl: `${base}device`,
          tokenUrl: `${base}token`,
          scopes,
          ...(advertised && { refreshUrl: `${base}refresh` }),
        },
      },
    },
  });

  return { Authorize: [key, read ? "Read" : "Write", origin, advertised] };
}

type CreateClient = (options: ClientOptions) => {
  jobs: { list(): Promise<{ status: number }> };
};

const consumer = `
  const { jobs } = api.createClient({
    authorize(context) {
      const scheme = context.securitySchemes?.["Device"];
      if (scheme?.type === "oauth2") {
        type Metadata = Assert<Equal<typeof scheme.oauth2MetadataUrl, string | undefined>>;
        const device = scheme.flows.deviceAuthorization;
        // not every OAuth2 scheme offers the device flow
        /*TS18048*/device/*end*/.tokenUrl;
        if (device) {
          type Device = Assert<Equal<typeof device.deviceAuthorizationUrl, string>>;
          type Token = Assert<Equal<typeof device.tokenUrl, string>>;
          type Refresh = Assert<Equal<typeof device.refreshUrl, string | undefined>>;
          // the advertised scopes are read-only
          /*TS2542*/device.scopes["write"]/*end*/ = "changed";
        }
      }
      return { Device: { headers: { "X-Identity": "Direct" } } };
    },
  });
  jobs.list();
`;

async function compile(
  value: ReturnType<typeof document>,
  check: ReturnType<typeof checkedModules>
) {
  const result = await Sta.generate({
    source: { kind: "document", baseUri, value },
  });

  if (!result.ok) {
    return { outcome: invalid(result.diagnostics), hooks: [] };
  }

  assert.isEmpty(result.diagnostics);
  const entry = await check(result, consumer);

  return await vi.importActual<{ createClient: CreateClient }>(entry);
}

async function submit(createClient: CreateClient, tls: boolean) {
  const hooks: object[] = [];
  const baseUrl = tls ? secure : "http://api.example.test/v1/";

  const { jobs } = createClient({
    baseUrl,
    authorize(context) {
      hooks.push(observe(context));

      return {
        Device: { headers: { "X-Identity": "Direct" } },
        Alias: { headers: { "X-Identity": "Indirect" } },
        "./Device": { headers: { "X-Identity": "Uri" } },
      };
    },
    async fetch(request) {
      assert.instanceOf(request, Request);
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(request.url, `${baseUrl}jobs`);
      assert.strictEqual(await request.text(), "");
      const key = request.headers.get("X-Identity");
      assert.deepStrictEqual(
        Object.fromEntries(request.headers),
        key === null ? {} : { "x-identity": key }
      );
      hooks.push({ Fetch: key === null ? "None" : { Some: key } });

      return new Response(null, { status: 204 });
    },
  });

  try {
    const reply = await jobs.list();
    assert.strictEqual(reply.status, 204);

    return { outcome: "Sent", hooks };
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    assert.strictEqual(
      error.message,
      "Authentication endpoints require HTTPS without credentials"
    );

    return { outcome: "InsecureServer", hooks };
  }
}

function* fixtures() {
  for (const [reference, key] of Object.entries(names)) {
    for (const requirement of ["Inherit", "Replace", "Clear"]) {
      for (const flow of flows) {
        yield { reference, requirement, flow, key };
      }
    }
  }
}

const initial = { input: "None", reads: [], outcome: "Idle", hooks: [] };

describe("OpenAPI 3.2 device authorisation", () => {
  it.runIf(useJsonSchemaRs)(
    "separates structural flow requirements from endpoint policy",
    async () => {
      const inputs = flows.map((flow) =>
        document("Name", "Inherit", flow, "Device")
      );

      const valid = flows.map(
        (flow) => !["NoDevice", "NoToken", "NoScopes"].includes(flow)
      );

      await expect(validateBatch(openapi32, inputs)).resolves.toStrictEqual(
        valid
      );
      await expect(validateBase("3.2", inputs)).resolves.toStrictEqual(valid);
    }
  );

  it(
    "observes reference reads, original diagnostics and effective scheme metadata",
    { timeout: 60_000 },
    async () => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      onTestFinished(() => {
        vi.unstubAllGlobals();
      });

      const check = checkedModules();

      for (const { reference, requirement, flow, key } of fixtures()) {
        const reads: string[] = [];
        vi.stubGlobal(
          "fetch",
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            const { url } = request;
            const origin = remote.get(url);
            reads.push(origin ?? url);
            assert.isDefined(origin, url);
            assert.strictEqual(request.method, "GET");
            assert.strictEqual(await request.text(), "");

            return Response.json(declaration(flow, origin));
          }
        );
        const value = document(reference, requirement, flow, key);

        const result = await compile(value, check);

        for (const tls of [true, false]) {
          const input = { reference, requirement, flow, tls };

          const effect =
            "createClient" in result
              ? await submit(result.createClient, tls)
              : result;

          const state = {
            input: { Some: input },
            reads: [...reads],
            ...effect,
          };

          trace.push(
            { action: "submit", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      await expect(checkAllTransitions("identity", trace)).resolves.toBe(432);
    }
  );
});
