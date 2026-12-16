import { vi } from "vitest";

import type * as Sta from "../../src/index.ts";

// Exercise runtime validation with the unchecked inputs a JavaScript caller
// can supply. The package test checks the corresponding TypeScript diagnostics.
export const javascript = await vi.importActual<{
  generate(input: {
    source: unknown;
    plugins?: readonly unknown[];
  }): ReturnType<typeof Sta.generate>;
  write(
    input: { ok: unknown; files: readonly unknown[] },
    options: Sta.WriteOptions
  ): ReturnType<typeof Sta.write>;
}>("../../src/index.ts");
