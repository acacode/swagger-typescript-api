import { assert, expect } from "vitest";
import * as z from "zod/mini";

interface Issue {
  code: z.core.$ZodIssue["code"];
  path: (string | number)[];
  expected?: string;
  values?: unknown[];
  errors?: Issue[][];
}

export function invalidType(
  expected: string,
  ...path: (string | number)[]
): Issue {
  return { code: "invalid_type", expected, path };
}

// A schema with object keywords but no explicit type also accepts the
// five non-object JSON types. Each rejected alternative reports its own issue.
export function objectUnion(...fields: Issue[]): Issue {
  return {
    code: "invalid_union",
    path: [],
    errors: [
      [{ code: "invalid_value", values: [null], path: [] }],
      [invalidType("boolean")],
      [invalidType("string")],
      [invalidType("number")],
      [invalidType("array")],
      fields,
    ],
  };
}

export function bodyIssues(...expected: Issue[]) {
  return ({ cause }: TypeError) => {
    assert.instanceOf(cause, z.core.$ZodError);
    expect(cause.issues).toMatchObject(expected);
  };
}
