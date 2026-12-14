import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { checkAllStates } from "./trace.ts";
import type { Observation } from "./trace.ts";

const int64 = { type: "integer", format: "int64" };
const content = (schema: JsonValue) => ({ "application/json": { schema } });

const source = doc({
  openapi: "3.1.0",
  components: {
    securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } },
  },
  paths: {
    "/totals": {
      post: {
        operationId: "save",
        security: [{ session: [] }],
        requestBody: { required: true, content: content(int64) },
        responses: {
          200: { description: "Saved", content: content(int64) },
          "2XX": {
            description: "Added",
            content: content({ ...int64, minimum: 0 }),
          },
          default: {
            description: "Error",
            content: content({ ...int64, maximum: -1 }),
          },
        },
      },
    },
  },
});

type Result = HttpCase<string, number, Decoded<string, bigint>>;

type CreateClient = (options: ClientOptions) => {
  totals: { save(input: { body: bigint }): Promise<Result> };
};

const amounts = new Map([
  [-9_223_372_036_854_775_808n, "Minimum"],
  [9_223_372_036_854_775_807n, "Maximum"],
  [9_223_372_036_854_775_808n, "Overflow"],
]);

function amount(value: bigint) {
  const name = amounts.get(value);

  if (name === undefined) {
    throw new Error(`Unmodelled int64 value ${value}`);
  }

  return name;
}

const initial = {
  input: "None",
  credentials: "None",
  cookies: "None",
  wire: "None",
  outcome: "Pending",
};

type State = Record<keyof typeof initial, JsonValue>;

interface ServerReply {
  status: number;
  revision: string;
  value: bigint;
}

function* replies() {
  for (const status of [200, 201, 404]) {
    for (const revision of ["First", "Second"]) {
      for (const value of amounts.keys()) {
        yield { status, revision, value };
      }
    }
  }
}

async function exchange(
  createClient: CreateClient,
  events: Observation[],
  body: bigint,
  present: boolean,
  { status, revision, value }: ServerReply
) {
  let state: State = initial;

  function step(action: string, fields: Partial<State>, ...args: JsonValue[]) {
    state = { ...state, ...fields };
    events.push({ action, args, state });
  }

  const client = createClient({
    baseUrl: "https://example.test",
    authorize() {
      step("authorize", { credentials: { Some: present } }, present);

      return present ? { session: { cookies: { sid: "test" } } } : {};
    },
    applyCookies(_url, cookies, headers) {
      step("applyCookies", { cookies: { Some: cookies["sid"] === "test" } });
      headers.set("Cookie", `sid=${cookies["sid"]}`);
    },
    async fetch(message) {
      const request = new Request(message);

      const wire = {
        sent: amount(BigInt(await request.text())),
        json: request.headers.get("Content-Type") === "application/json",
        authenticated: request.headers.get("Cookie") === "sid=test",
        status,
        revision,
        value: amount(value),
      };

      step("fetch", { wire: { Some: wire } }, status, revision, wire.value);

      return new Response(String(value), {
        status,
        headers: { "Content-Type": "application/json", "X-Revision": revision },
      });
    },
  });

  const input = amount(body);
  step("submit", { input: { Some: input } }, input);

  try {
    const reply = await client.totals.save({ body });

    const result = {
      status: reply.status,
      ok: reply.ok,
      branch: `Status${reply.match}`,
      revision: reply.headers.get("X-Revision"),
      body:
        reply.body.kind === "decoded"
          ? { decoded: amount(reply.body.data) }
          : reply.body.kind,
    };

    step("resolve", { outcome: { Reply: result } });
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    step("reject", { outcome: error.name });
  }
}

describe("generated client conformance", () => {
  it("checks int64 exchanges against the Spock model", async () => {
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { createClient } = await vi.importActual<{
      createClient: CreateClient;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const events: Observation[] = [
      { action: "init", args: [], state: initial },
    ];

    for (const body of amounts.keys()) {
      for (const present of [true, false]) {
        for (const reply of replies()) {
          await exchange(createClient, events, body, present, reply);
        }
      }
    }

    expect(events.filter(({ action }) => action === "submit")).toHaveLength(
      108
    );
    await checkAllStates("exchange", events);
  });
});
