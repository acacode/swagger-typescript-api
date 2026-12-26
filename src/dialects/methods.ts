import { GenerationError } from "../ir.ts";
import type { Operation, Report } from "../ir.ts";
import { forbidsRequestBody } from "../runtime/representations.ts";
import type { Dialect } from "./positions.ts";

export function additionalMethodError(dialect: Dialect, method: string) {
  const rules = dialect.additionalOperations;

  if (!rules) {
    const spec = dialect.swagger ? "Swagger" : "OpenAPI";

    return `${spec} ${dialect.version} does not define the operation field "${method}".`;
  }

  if (!new RegExp(rules.pattern, "u").test(method)) {
    return "Expected a valid HTTP method token in additionalOperations.";
  }

  if (rules.reserved.includes(method)) {
    return `Use the ${method.toLowerCase()} field for ${method} instead of additionalOperations.`;
  }

  return null;
}

// Fetch forbids three methods and normalises six others case-insensitively.
const forbidden = new Set(["CONNECT", "TRACE", "TRACK"]);
const normalised = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);

export function fetchOperation(
  operation: Operation,
  report: Report
): Operation {
  const { wireMethod, body, source } = operation;
  const upper = wireMethod.toUpperCase();
  let reason: string | undefined;

  if (forbidden.has(upper)) {
    reason = `Fetch forbids ${wireMethod} requests.`;
  } else if (wireMethod !== upper && normalised.has(upper)) {
    reason = `Fetch changes the HTTP method ${wireMethod} to ${upper}.`;
  } else if (body && forbidsRequestBody(wireMethod)) {
    reason = `Fetch forbids request bodies on ${wireMethod}.`;

    if (!body.required) {
      report({
        code: "INPUT_OPERATION",
        severity: "warning",
        message: `${reason} The client omits the optional request body.`,
        source,
      });
      const { body: _, ...withoutBody } = operation;

      return withoutBody;
    }
  }

  if (reason !== undefined) {
    throw new GenerationError(
      "INPUT_OPERATION",
      `${reason} Filter this operation or use --no-client to generate contracts only.`,
      source
    );
  }

  return operation;
}
