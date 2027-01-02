import * as z from "zod";

import { entriesOf, isString, isUriReference } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, NodeRef, Operation } from "../ir.ts";
import type { SecurityScheme } from "../runtime/types.ts";
import { follow } from "./content.ts";
import { fields } from "./positions.ts";
import type { Edge, Position } from "./positions.ts";

const requirements = z.array(entriesOf(z.array(z.string())));

function alternatives(graph: Graph, owner: NodeRef) {
  const { value, location } = graph.child(owner, "security");

  if (value === undefined) {
    return [];
  }

  const parsed = requirements.safeParse(value);

  if (!parsed.success) {
    throw new GenerationError(
      "INPUT_SECURITY",
      "Expected security alternatives with a list of scopes per scheme.",
      location
    );
  }

  return parsed.data;
}

const component = (graph: Graph, name: string) =>
  graph.child(graph.root, "components", "securitySchemes", name);

// Entry-document names take precedence, even when they look like URI references.
export function addSecurityEdges(
  graph: Graph,
  { node: owner, kind }: Position,
  edges: Edge[]
) {
  if (
    graph.dialect.security !== "references" ||
    (kind !== "root" && kind !== "operation")
  ) {
    return;
  }

  for (const [index, group] of alternatives(graph, owner).entries()) {
    for (const [ref] of group) {
      if (component(graph, ref).value !== undefined) {
        continue;
      }

      const source = graph.child(owner, "security", index, ref);

      if (!isUriReference(ref) || !ref) {
        throw new GenerationError(
          "INPUT_SECURITY",
          "Expected a security scheme name or URI reference.",
          source.location
        );
      }

      edges.push({ source, ref, section: "securitySchemes", mapping: false });
    }
  }
}

const endpoint = z.string().refine((value) => {
  if (!value || !isUriReference(value)) {
    return false;
  }

  const url = URL.parse(value, "https://server.invalid/");

  return url?.protocol === "https:" && !url.username && !url.password;
}, "Expected an HTTPS URL or a relative endpoint.");

const scopes = z.transform((value, ctx) => {
  if (!z.util.isPlainObject(value)) {
    ctx.addIssue("Expected a map of OAuth scopes.");

    return z.NEVER;
  }

  const entries = new Map<string, string>();

  for (const [name, description] of Object.entries(value)) {
    if (!isString(description)) {
      ctx.addIssue({
        code: "custom",
        message: "Expected a scope description.",
        path: [name],
      });

      return z.NEVER;
    }

    entries.set(name, description);
  }

  return Object.fromEntries(entries);
});

const flow = z.object({
  scopes,
  refreshUrl: endpoint.exactOptional(),
});

const token = flow.extend({ tokenUrl: endpoint });

const flows = z.object({
  implicit: flow.extend({ authorizationUrl: endpoint }).exactOptional(),
  password: token.exactOptional(),
  clientCredentials: token.exactOptional(),
  authorizationCode: token
    .extend({ authorizationUrl: endpoint })
    .exactOptional(),
  deviceAuthorization: token
    .extend({ deviceAuthorizationUrl: endpoint })
    .exactOptional(),
});

const scheme = z.object({ deprecated: z.boolean().default(false) });

const securityScheme = z.discriminatedUnion("type", [
  scheme.extend({
    type: z.literal("apiKey"),
    name: z.string(),
    in: z.enum(["header", "query", "cookie"]),
  }),
  scheme.extend({
    type: z.literal("http"),
    scheme: z.string(),
    bearerFormat: z.string().exactOptional(),
  }),
  scheme.extend({ type: z.literal("mutualTLS") }),
  scheme.extend({
    type: z.literal("oauth2"),
    flows,
    oauth2MetadataUrl: endpoint.exactOptional(),
  }),
  scheme.extend({
    type: z.literal("openIdConnect"),
    openIdConnectUrl: endpoint,
  }),
]);

function resolveScheme(
  graph: Graph,
  owner: NodeRef,
  name: string
): SecurityScheme {
  const named = component(graph, name);

  const entry =
    named.value === undefined
      ? graph.resolve(owner, name, "securitySchemes")
      : named;

  const { node, ...docs } = follow(graph, entry, "securitySchemes");
  const parsed = securityScheme.safeParse(node.value);

  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = issue?.path.map(String) ?? [];
    throw new GenerationError(
      "INPUT_SECURITY",
      issue?.message ?? "Invalid security scheme.",
      graph.child(node, ...path).location
    );
  }

  return { ...parsed.data, ...docs };
}

export function securityFor(
  graph: Graph,
  operation: NodeRef
): Pick<Operation, "security" | "securitySchemes"> {
  const owner =
    fields(operation)["security"] === undefined ? graph.root : operation;

  const security = alternatives(graph, owner).map((entries) =>
    Object.fromEntries(entries)
  );

  if (graph.dialect.security === "names" || !security.length) {
    return { security };
  }

  const names = new Set(security.flatMap((group) => Object.keys(group)));

  if (graph.dialect.security === "certificates") {
    // 3.1 supports client certificates but only component names can
    // identify a scheme. Leave URI keys and 3.2 endpoint metadata inert.
    const schemes = new Map<string, SecurityScheme>();

    for (const name of names) {
      const entry = component(graph, name);
      const { node, ...docs } = follow(graph, entry, "securitySchemes");
      const data = fields(node);

      if (data["type"] === "mutualTLS") {
        // Preserve an explicit flag without imposing the 3.2 schema on 3.1.
        const deprecated = data["deprecated"] === true;
        schemes.set(name, { type: "mutualTLS", deprecated, ...docs });
      }
    }

    return schemes.size
      ? { security, securitySchemes: Object.fromEntries(schemes) }
      : { security };
  }

  const securitySchemes = Object.fromEntries(
    names.values().map((name) => [name, resolveScheme(graph, owner, name)])
  );

  return { security, securitySchemes };
}
