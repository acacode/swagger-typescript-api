import type { JsonValue } from "../../src/ir.ts";
import dialect31 from "../../vendor/openapi/3.1-dialect.json" with { type: "json" };
import meta31 from "../../vendor/openapi/3.1-meta.json" with { type: "json" };
import base31 from "../../vendor/openapi/3.1-schema-base.json" with { type: "json" };
import schema31 from "../../vendor/openapi/3.1.json" with { type: "json" };
import dialect32 from "../../vendor/openapi/3.2-dialect.json" with { type: "json" };
import meta32 from "../../vendor/openapi/3.2-meta.json" with { type: "json" };
import base32 from "../../vendor/openapi/3.2-schema-base.json" with { type: "json" };
import schema32 from "../../vendor/openapi/3.2.json" with { type: "json" };
import { validateBatch } from "./jsonschema-rs.ts";

// Bundled resources keep their own $id. The outer $dynamicAnchor selects
// the Schema Object dialect even inside nested applicators.
const profiles = {
  "3.1": {
    ...base31,
    $defs: {
      ...base31.$defs,
      document: schema31,
      dialectResource: dialect31,
      meta: meta31,
    },
  },
  "3.2": {
    ...base32,
    $defs: {
      ...base32.$defs,
      document: schema32,
      dialectResource: dialect32,
      meta: meta32,
    },
  },
};

export const validateBase = async (
  version: keyof typeof profiles,
  documents: readonly JsonValue[]
) => await validateBatch(profiles[version], documents);
