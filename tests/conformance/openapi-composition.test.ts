import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { doc, pets } from "../support.ts";
import { checkedModules } from "./client.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const integer = { type: "integer" };

function record(properties: Raw) {
  return { type: "object", required: Object.keys(properties), properties };
}

function delivery(openapi: string) {
  const tag = (value: string) =>
    openapi === "3.0.3"
      ? { ...text, enum: [value] }
      : { ...text, const: value };

  const addresses = [ref("ById"), ref("ByAlias")];

  const schemas = {
    ById: record({ id: integer }),
    ByAlias: record({ alias: text }),
    Either: { anyOf: addresses },
    ExactlyOne: { oneOf: addresses },
    Push: {
      allOf: [record({ kind: tag("push"), topic: text }), ref("Either")],
    },
    Mail: {
      allOf: [
        record({ kind: tag("mail"), mailbox: integer }),
        ref("ExactlyOne"),
      ],
    },
    Route: {
      oneOf: [ref("Push"), ref("Mail")],
      discriminator: {
        propertyName: "kind",
        mapping: { push: ref("Push").$ref, mail: ref("Mail").$ref },
      },
    },
    Revoked: record({ revoked: { type: "boolean", enum: [true] } }),
    Delivery: {
      allOf: [
        record({ sequence: integer }),
        ref("Route"),
        { not: ref("Revoked") },
      ],
    },
  };

  const content = { "application/json": { schema: ref("Delivery") } };

  const post = {
    operationId: "send",
    requestBody: { required: true, content },
    responses: { 200: { description: "Sent", content } },
  };

  return doc({
    openapi,
    info: { title: "Delivery", version: "1" },
    components: { schemas },
    paths: { "/delivery": { post } },
  });
}

const consumer = `
  type Input = api.SendInput["body"];
  type Output = Extract<Extract<api.SendResult, { match: "200" }>["body"], { kind: "decoded" }>["data"];
  type Request = Assert<Equal<Input, api.Delivery>>;
  type Reply = Assert<Equal<Output, api.Delivery>>;
  type Tags = Assert<Equal<Output["kind"], "push" | "mail">>;

  const push: Input = { sequence: 1, kind: "push", topic: "news", id: 3, alias: "new" };
  const mail: Output = { sequence: 2, kind: "mail", mailbox: 4, alias: "new" };
  function destination(item: Output): string {
    if (item.kind === "push") {
      const topic: string = item.topic;
      return topic;
    }
    const mailbox: number = item.mailbox;
    return mailbox.toFixed();
  }
  type Accepts<T> = T extends Input ? true : false;
  type NoAddress = Assert<Equal<Accepts<{sequence: 1; kind: "push"; topic: "news"}>, false>>;
  type WrongTag = Assert<Equal<Accepts<{sequence: 1; kind: "mail"; topic: "news"; id: 3}>, false>>;
  type MissingBase = Assert<Equal<Accepts<{kind: "mail"; mailbox: 4; id: 3}>, false>>;
  type WrongId = Assert<Equal<Accepts<{sequence: 1; kind: "push"; topic: "news"; id: "3"}>, false>>;
  type InvalidTag = Assert<Equal<Accepts<{sequence: 1; kind: "other"; mailbox: 4; id: 3}>, false>>;
`;

const push = { sequence: 1, kind: "push", topic: "news" };
const mail = { sequence: 2, kind: "mail", mailbox: 4 };
const both = { id: 3, alias: "new" };
const valid = { ...push, ...both };

const samples: [Raw, boolean][] = [
  // Both addresses match. Only the push branch permits that overlap.
  [valid, true],
  [{ ...mail, ...both }, false],
  [{ ...mail, id: 3 }, true],
  [{ ...mail, alias: "new" }, true],
  [{ ...push, id: "3" }, false],
  [push, false],
  [mail, false],
  [{ ...valid, revoked: true }, false],
  [{ ...valid, revoked: false }, true],
  [{ ...valid, kind: "other" }, false],
  [{ ...push, kind: "mail", id: 3 }, false],
  [{ kind: "mail", mailbox: 4, id: 3 }, false],
];

interface Module {
  DeliverySchema: z.ZodMiniType;
  createClient: (options: ClientOptions) => {
    delivery: {
      send: (input: {
        body: Raw;
      }) => Promise<HttpCase<string, number, unknown>>;
    };
  };
}

describe.each(["3.0.3", "3.1.0"])(
  "OpenAPI %s composed delivery routes",
  (openapi) => {
    it("excludes shared literals from oneOf and preserves them in anyOf", async () => {
      const alternative = [ref("Public"), ref("Private")];

      const schemas = {
        Public: { type: "string", enum: ["feed", "shared"] },
        Private: { type: "string", enum: ["inbox", "shared"] },
        Exclusive: { oneOf: alternative },
        Either: { anyOf: alternative },
        Impossible: { oneOf: [ref("Public"), ref("Public")] },
        Code: { oneOf: [{ enum: [1, 2] }, { enum: [2, 3] }] },
      };

      const result = await pets({
        source: schemaDocument(openapi, schemas),
        client: false,
      });

      expect(result.diagnostics).toStrictEqual([]);
      await expect(
        consumerDiagnostics(
          result,
          `
        type Exclusive = Assert<Equal<api.Exclusive, "feed" | "inbox">>;
        type Either = Assert<Equal<api.Either, "feed" | "shared" | "inbox">>;
        type Impossible = Assert<Equal<api.Impossible, never>>;
        type Code = Assert<Equal<api.Code, 1 | 3>>;
      `
        )
      ).resolves.toStrictEqual([]);

      const accepts = await validators(openapi, schemas);
      expect([
        accepts("Exclusive", "shared"),
        accepts("Exclusive", "inbox"),
        accepts("Either", "shared"),
        accepts("Impossible", "feed"),
        accepts("Code", 2),
        accepts("Code", 1),
      ]).toStrictEqual([false, true, true, false, false, true]);
    });

    it("narrows tagged branches in standalone contracts", async () => {
      const result = await pets({ source: delivery(openapi), client: false });
      await expect(
        consumerDiagnostics(result, consumer)
      ).resolves.toStrictEqual([]);
    });

    it("checks the same nested alternatives in named validators, requests and replies", async () => {
      const result = await pets({ source: delivery(openapi) });

      const entry = await checkedModules()(result, consumer);

      const { DeliverySchema, createClient } =
        await vi.importActual<Module>(entry);

      const fetch = vi.fn<typeof globalThis.fetch>();

      const { send } = createClient({
        baseUrl: "https://delivery.test",
        fetch,
      }).delivery;

      for (const [body] of samples.filter(([, accepted]) => !accepted)) {
        await expect(send({ body })).rejects.toMatchObject({
          message: "Invalid request body",
        });
      }

      expect(fetch).not.toHaveBeenCalled();

      for (const [body, accepted] of samples) {
        expect({
          body,
          accepted: DeliverySchema.safeParse(body).success,
        }).toStrictEqual({ body, accepted });

        fetch.mockResolvedValueOnce(Response.json(body));
        const response = await send({ body: accepted ? body : valid });
        expect(response.body).toMatchObject(
          accepted ? { kind: "decoded", data: body } : { kind: "invalid" }
        );
      }
    });
  }
);
