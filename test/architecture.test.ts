import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type BoundaryPolicy,
  defaultPolicy,
  extractModuleFacts,
  findDependencyCycles,
  validateArchitecture,
} from "../scripts/architecture.ts";

describe("architecture boundary gate", () => {
  it("passes on the real src/ tree with zero cycles or forbidden imports/globals", () => {
    const sources = new Map(
      readdirSync("src")
        .filter((name) => name.endsWith(".ts"))
        .map((name) => [`src/${name}`, readFileSync(`src/${name}`, "utf8")] as const),
    );
    const policy = defaultPolicy();
    expect(policy.deps["src/shape.ts"]).toEqual([]);
    expect(policy.deps["src/marks.ts"]).toEqual([]);
    expect(validateArchitecture(sources)).toEqual([]);
  });

  it("detects dependency cycles in layer definitions", () => {
    expect(findDependencyCycles({ a: ["b"], b: ["c"], c: [] })).toEqual([]);
    expect(findDependencyCycles({ a: ["b"], b: ["a"] })).toEqual(["b -> a"]);
    expect(findDependencyCycles({ a: ["missing"] })).toEqual([]);
  });

  it("extracts static, re-export, and dynamic imports plus ambient globals while ignoring property names, imports, and types", () => {
    const source = [
      'import type { Foo } from "./a.ts";',
      'import { fetch as localFetch } from "./b.ts";',
      'import Date from "./c.ts";',
      'import * as chrome from "./d.ts";',
      'export { setTimeout } from "./e.ts";',
      'export * from "./f.ts";',
      'const lazy = () => import("./g.ts");',
      "type UsesDate = typeof chrome;",
      "interface UsesTimer { t: typeof setTimeout; }",
      "const obj = { fetch: 1, chrome: 2, Date: 3 };",
      "class Box { fetch = 1; setTimeout() { return 0; } }",
      "const safe = obj.fetch + obj.chrome + Date.parse('2026-01-01');",
      "export { lazy, safe, Box, localFetch, Date, chrome };",
    ].join("\n");
    const facts = extractModuleFacts("src/sample.ts", source);
    expect(facts?.imports).toEqual([
      "./a.ts",
      "./b.ts",
      "./c.ts",
      "./d.ts",
      "./e.ts",
      "./f.ts",
      "./g.ts",
    ]);
    expect([...(facts?.globals ?? [])]).toEqual([]);

    const computedAndValues = [
      "const a = obj[fetch];",
      "const b = { [clearTimeout]: 1, x: setInterval };",
      "class C { [clearInterval] = 1; [chrome]() {} }",
      'const d = Date["parse"]("2026-01-01");',
      "const e = chrome.parse();",
      "const f = Date.now();",
      "const g = setTimeout(() => 0, 1);",
      "const h = import(a);",
      "export { a, b, C, d, e, f, g, h };",
    ].join("\n");
    const caught = extractModuleFacts("src/caught.ts", computedAndValues);
    expect(caught?.imports).toEqual([]);
    expect([...(caught?.globals ?? [])].sort()).toEqual([
      "Date",
      "chrome",
      "clearInterval",
      "clearTimeout",
      "fetch",
      "setInterval",
      "setTimeout",
    ]);
    expect(
      extractModuleFacts("src/date-parse-only.ts", 'export const x = Date["parse"]("1");')?.globals,
    ).toEqual(new Set(["Date"]));
    expect(
      extractModuleFacts("src/chrome-parse.ts", "export const x = chrome.parse();")?.globals,
    ).toEqual(new Set(["chrome"]));
    expect(
      extractModuleFacts("src/date-prop.ts", "export const x = parse(Date);")?.globals,
    ).toEqual(new Set(["Date"]));
    expect(extractModuleFacts("src/bad.ts", "const = ;")).toBeUndefined();
  });

  it("rejects unlisted files, missing declared files, forbidden imports, cycles, parse errors, and forbidden globals", () => {
    const policy: BoundaryPolicy = {
      deps: {
        "src/a.ts": [],
        "src/b.ts": ["src/a.ts"],
      },
      chromeAllowed: new Set(),
      fetchAllowed: new Set(),
      clockAllowed: new Set(),
    };
    const badSources = new Map([
      ["src/a.ts", 'import { x } from "node:fs"; const y = chrome.tabs; export { x, y };'],
      [
        "src/b.ts",
        'import { a } from "./a.ts"; const f = fetch("x"); const t = setTimeout(a, 1); export { f, t };',
      ],
      ["src/stray.ts", "export const stray = 1;"],
    ]);
    const problems = validateArchitecture(badSources, policy);
    expect(problems).toContain('src/a.ts: forbidden import "node:fs"');
    expect(problems).toContain("src/a.ts: direct chrome global is forbidden");
    expect(problems).toContain("src/b.ts: direct fetch global is forbidden");
    expect(problems).toContain("src/b.ts: direct setTimeout global is forbidden");
    expect(problems).toContain(
      "src/stray.ts: unlisted module; declare its layer in scripts/architecture.ts",
    );

    const allowedPolicy: BoundaryPolicy = {
      deps: { "src/a.ts": [] },
      chromeAllowed: new Set(["src/a.ts"]),
      fetchAllowed: new Set(["src/a.ts"]),
      clockAllowed: new Set(["src/a.ts"]),
    };
    expect(
      validateArchitecture(
        new Map([["src/a.ts", 'export const x = [chrome, fetch("u"), Date.now()];']]),
        allowedPolicy,
      ),
    ).toEqual([]);

    const upward = validateArchitecture(
      new Map([
        ["src/a.ts", 'import "./b.ts";'],
        ["src/b.ts", "export const b = 1;"],
      ]),
      policy,
    );
    expect(upward).toEqual(['src/a.ts: forbidden import "./b.ts"']);

    const missingAndCycle = validateArchitecture(new Map([["src/a.ts", "const = ;"]]), {
      ...policy,
      deps: { "src/a.ts": ["src/b.ts"], "src/b.ts": ["src/a.ts"] },
    });
    expect(missingAndCycle).toContain("dependency cycle detected: src/b.ts -> src/a.ts");
    expect(missingAndCycle).toContain(
      "src/b.ts: declared in scripts/architecture.ts but missing from src/",
    );
    expect(missingAndCycle).toContain("src/a.ts: failed to parse");
  });
});
