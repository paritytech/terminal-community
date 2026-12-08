// The e2e TrUAPI test host decodes frames with a table generated from
// @parity/truapi (scripts/gen-truapi-wire-table.mjs). A bump that skips the
// regeneration fails here instead of as a confusing e2e failure.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as W from "@parity/truapi/wire-table";
import { TRUAPI_VERSION, WIRE } from "../e2e/host/truapi-wire.gen";

const truapiDir = join(dirname(fileURLToPath(import.meta.resolve("@parity/truapi/scale"))), "..");
const installed = JSON.parse(readFileSync(join(truapiDir, "package.json"), "utf8")).version as string;

describe("e2e TrUAPI wire table", () => {
  it("was generated from the installed @parity/truapi", () => {
    expect(TRUAPI_VERSION).toBe(installed);
  });

  it("lists every method of the installed wire table, at its ids", () => {
    const table = W as unknown as Record<string, { trait: number; method: number }>;
    const names = Object.keys(table).filter((k) => typeof table[k]?.trait === "number");
    expect(WIRE.map((e) => e.name).sort()).toEqual(names.sort());
    for (const e of WIRE) expect([e.trait, e.method]).toEqual([table[e.name].trait, table[e.name].method]);
  });
});
