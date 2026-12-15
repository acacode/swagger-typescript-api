import { describe, expect, it } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { listen } from "../http.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const openapi = "3.2.1";
const responses = { 204: { description: "Done" } };

const metadata =
  "https://auth.example.test/.well-known/oauth-authorization-server";

const deviceAuthorization = {
  deviceAuthorizationUrl: "https://auth.example.test/device",
  tokenUrl: "https://auth.example.test/token",
  scopes: { read: "List jobs", ["__proto__"]: "Own key" },
};

const oauth = {
  type: "oauth2",
  deprecated: true,
  oauth2MetadataUrl: metadata,
  flows: { deviceAuthorization },
};

const secured = (scheme: Raw) =>
  doc({
    openapi,
    components: { securitySchemes: { Auth: scheme } },
    paths: {
      "/items": {
        get: { operationId: "list", security: [{ Auth: [] }], responses },
      },
    },
  });

describe("OpenAPI 3.2 security metadata", () => {
  it("exposes only the required alternatives, preserves names and never fetches OAuth metadata", async () => {
    const apiKey = { type: "apiKey", name: "X-Key", in: "header" };

    const securitySchemes = {
      Auth: oauth,
      Alias: {
        $ref: "#/components/securitySchemes/Auth",
        description: "For devices",
      },
      Key: apiKey,
      Ignored: { type: "http", scheme: "bearer" },
    };

    const security = [{ Alias: ["read"], Key: ["operator"] }, {}];
    const uri = "#/components/securitySchemes/Auth";

    const source = doc({
      openapi,
      components: { securitySchemes },
      security,
      paths: {
        "/jobs": {
          query: { operationId: "list", responses },
          additionalOperations: {
            Search: {
              operationId: "search",
              security: [{ [uri]: [] }],
              responses,
            },
          },
          post: { operationId: "submit", security: [], responses },
        },
      },
    });

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      const calls=[];
      const {jobs}=createClient({
        baseUrl:"https://api.example.test",
        authorize({method,security,securitySchemes}){
          calls.push({method,security,securitySchemes});
          return {Alias:{headers:{Authorization:"first"}},Key:{headers:{"X-Key":"key"}},["${uri}"]:{headers:{Authorization:"second"}}};
        },
        async fetch(request){
          calls.push([request.method,request.url,request.headers.get("Authorization"),request.headers.get("X-Key")]);
          return new Response(null,{status:204});
        }
      });
      await jobs.list();
      await jobs.search();
      await jobs.submit();
      console.log(JSON.stringify(calls));
    `
    );

    const url = "https://api.example.test/jobs";
    expect(JSON.parse(stdout)).toStrictEqual([
      {
        method: "QUERY",
        security,
        securitySchemes: {
          Alias: { ...oauth, description: "For devices" },
          Key: { ...apiKey, deprecated: false },
        },
      },
      ["QUERY", url, "first", "key"],
      {
        method: "Search",
        security: [{ [uri]: [] }],
        securitySchemes: { [uri]: oauth },
      },
      ["Search", url, "second", null],
      ["POST", url, null, null],
    ]);

    const issues = await consumerDiagnostics(
      result,
      `
      api.createClient({ authorize({securitySchemes}) {
        const scheme=securitySchemes?.["Alias"];
        if(scheme?.type==="oauth2"){
          const flow=scheme.flows.deviceAuthorization;
          if(flow){
            const token: string = flow.tokenUrl;
            const device: string = flow.deviceAuthorizationUrl;
            const scope: string|undefined = flow.scopes["read"];
          }
        }
        return {};
      } });
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("resolves implicit security names from the entry document and URIs from the referring document", async () => {
    const visited: string[] = [];

    const origin = await listen((url) => {
      visited.push(url.pathname);

      if (url.pathname === "/api") {
        return Response.json({
          openapi,
          components: {
            securitySchemes: { Auth: { type: "http", scheme: "bearer" } },
          },
          paths: { "/jobs": { $ref: "/remote#/components/pathItems/Remote" } },
        });
      }

      if (url.pathname === "/remote") {
        const security = [
          { Auth: [], "#/components/securitySchemes/Auth": [], "./Auth": [] },
          {},
        ];

        return Response.json({
          openapi,
          $self: "/logical/description",
          components: {
            securitySchemes: { Auth: { type: "http", scheme: "basic" } },
            pathItems: {
              Remote: { get: { security, operationId: "list", responses } },
            },
          },
        });
      }

      return Response.json({ type: "mutualTLS" });
    });

    const result = await pets({
      source: { kind: "url", url: new URL("api", origin).href },
    });

    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      await createClient({
        authorize({securitySchemes}) {console.log(JSON.stringify(securitySchemes)); return {};},
        fetch:async()=>new Response(null,{status:204}),
      }).jobs.list();
    `
    );

    expect(visited).toStrictEqual(["/api", "/remote", "/logical/Auth"]);
    expect(JSON.parse(stdout)).toStrictEqual({
      Auth: { type: "http", scheme: "bearer", deprecated: false },
      "#/components/securitySchemes/Auth": {
        type: "http",
        scheme: "basic",
        deprecated: false,
      },
      "./Auth": { type: "mutualTLS", deprecated: false },
    });
  });

  it("applies the configured reference policy to security URI keys", async () => {
    const source = {
      kind: "document" as const,
      baseUri: "https://api.example.test/entry",
      value: {
        openapi,
        security: [{ "./external": [] }],
        paths: { "/items": { get: { responses } } },
      },
    };

    await expect(
      generateApi({ source, references: "document" })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        { code: "REF_DENIED", source: { pointer: "/security/0/.~1external" } },
      ],
    });
  });

  it.each([
    { key: "bad%xy", code: "INPUT_SECURITY", pointer: "bad%xy" },
    { key: "#/missing", code: "REF_NOT_FOUND", pointer: "#~1missing" },
  ])(
    "reports invalid security requirement $key at its source",
    async ({ key, code, pointer }) => {
      const source = doc({
        openapi,
        security: [{ [key]: [] }],
        paths: { "/jobs": { get: { responses } } },
      });

      await expect(generateApi({ source })).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code, source: { pointer: `/security/0/${pointer}` } }],
      });
    }
  );

  it.each([
    {
      value: {
        ...oauth,
        flows: {
          deviceAuthorization: {
            deviceAuthorizationUrl: metadata,
            tokenUrl: metadata,
          },
        },
      },
      pointer: "/flows/deviceAuthorization/scopes",
    },
    {
      value: {
        ...oauth,
        flows: {
          deviceAuthorization: {
            ...deviceAuthorization,
            scopes: { "a~/b": 42 },
          },
        },
      },
      pointer: "/flows/deviceAuthorization/scopes/a~0~1b",
    },
    {
      value: { ...oauth, oauth2MetadataUrl: "http://auth.example.test" },
      pointer: "/oauth2MetadataUrl",
    },
    {
      value: {
        ...oauth,
        flows: { deviceAuthorization: { tokenUrl: metadata, scopes: {} } },
      },
      pointer: "/flows/deviceAuthorization/deviceAuthorizationUrl",
    },
    {
      value: {
        ...oauth,
        flows: {
          deviceAuthorization: { deviceAuthorizationUrl: metadata, scopes: {} },
        },
      },
      pointer: "/flows/deviceAuthorization/tokenUrl",
    },
    {
      value: {
        ...oauth,
        flows: {
          deviceAuthorization: {
            ...deviceAuthorization,
            tokenUrl: "http://localhost",
          },
        },
      },
      pointer: "/flows/deviceAuthorization/tokenUrl",
    },
    {
      value: {
        ...oauth,
        flows: {
          deviceAuthorization: {
            ...deviceAuthorization,
            deviceAuthorizationUrl: "ftp://auth.example.test/device",
          },
        },
      },
      pointer: "/flows/deviceAuthorization/deviceAuthorizationUrl",
    },
    {
      value: {
        ...oauth,
        flows: {
          deviceAuthorization: { ...deviceAuthorization, scopes: null },
        },
      },
      pointer: "/flows/deviceAuthorization/scopes",
    },
    { value: { type: "unsupported" }, pointer: "/type" },
  ])(
    "rejects invalid scheme metadata at $pointer",
    async ({ value, pointer }) => {
      await expect(
        generateApi({ source: secured(value) })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_SECURITY",
            source: { pointer: `/components/securitySchemes/Auth${pointer}` },
          },
        ],
      });
    }
  );

  it("resolves relative OAuth endpoints against the effective server and requires TLS before hooks", async () => {
    const flow = {
      ...deviceAuthorization,
      deviceAuthorizationUrl: "device",
      tokenUrl: "/token",
    };

    const source = secured({
      ...oauth,
      oauth2MetadataUrl: "/metadata",
      flows: { deviceAuthorization: flow },
    });

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      for(const scheme of ["http","https"]){
        const {items}=createClient({
          baseUrl:scheme+"://api.example.test/v1/",
          authorize({securitySchemes:{Auth}}){
            const flow=Auth.flows.deviceAuthorization;
            console.log(Auth.oauth2MetadataUrl,flow.tokenUrl,flow.deviceAuthorizationUrl);
            return {Auth:{headers:{Authorization:"auth"}}};
          },
          async fetch(){console.log("sent");return new Response(null,{status:204});}
        });
        try {await items.list();}catch(e){console.log(e.name);}
      }
    `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      "TypeError",
      "https://api.example.test/metadata https://api.example.test/token https://api.example.test/v1/device",
      "sent",
    ]);
  });

  it("leaves 3.2 metadata and URI-like keys inert in a 3.1 description", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        securitySchemes: {
          Auth: { ...oauth, oauth2MetadataUrl: "http://plain.test" },
        },
      },
      security: [{ Auth: [] }, { "./external": [] }, {}],
      paths: { "/jobs": { get: { operationId: "list", responses } } },
    });

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      await createClient({
        baseUrl:"https://api.example.test",
        authorize(context){ console.log(JSON.stringify([context.security,context.securitySchemes]));return {}; },
        fetch:async()=>new Response(null,{status:204}),
      }).jobs.list();
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual([
      [{ Auth: [] }, { "./external": [] }, {}],
      null,
    ]);
  });
});
