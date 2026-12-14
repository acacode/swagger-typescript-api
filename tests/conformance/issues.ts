import { assert, expect } from "vitest";
import * as z from "zod/mini";

export interface ExpectedIssue {
  code: z.core.$ZodIssue["code"];
  path: (string | number)[];
  expected?: string;
  origin?: string;
  minimum?: number;
  maximum?: number;
  inclusive?: boolean;
  matches?: number[];
  divisor?: number;
  values?: unknown[];
  errors?: ExpectedIssue[][];
}

// Both oneOf branches match. An empty union also has no branch errors.
export const oneOfOverlap: ExpectedIssue = {
  code: "invalid_union",
  path: [],
  errors: [],
  inclusive: false,
  matches: [0, 1],
};

export function invalidType(
  expected: string,
  ...path: (string | number)[]
): ExpectedIssue {
  return { code: "invalid_type", expected, path };
}

// A schema with object keywords but no explicit type also accepts the
// five non-object JSON types. Each rejected alternative reports its own issue.
export function objectUnion(...fields: ExpectedIssue[]): ExpectedIssue {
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

export type ValidationCheck = (failure: { cause?: unknown }) => void;

export function validationIssues(
  ...expected: ExpectedIssue[]
): ValidationCheck {
  return ({ cause }) => {
    assert.instanceOf(cause, z.core.$ZodError);
    expect(cause.issues).toMatchObject(expected);
  };
}
