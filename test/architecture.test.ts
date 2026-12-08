import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type BoundaryPolicy,
  collectSourceFiles,
  defaultPolicy,
  extractModuleFacts,
  findDependencyCycles,
  validateArchitecture,
} from "../scripts/architecture.ts";

const PURE_POLICY: BoundaryPolicy = {
  deps: { "src/a.ts": [] },
  chromeAllowed: new Set(),
  fetchAllowed: new Set(),
  clockAllowed: new Set(),
};

describe("architecture boundary gate", () => {
  it("passes on the real src/ tree using recursive file discovery", () => {
    const sources = collectSourceFiles("src");
    const policy = defaultPolicy();
    expect(
      Object.entries(policy.deps).map(([file, allowed]) => `${file}->${allowed.join(",")}`),
    ).toEqual([
      "src/shape.ts->",
      "src/marks.ts->",
      "src/kroger.ts->src/shape.ts",
      "src/messages.ts->src/shape.ts",
      "src/state.ts->src/kroger.ts,src/marks.ts,src/shape.ts",
      "src/transport.ts->src/kroger.ts,src/shape.ts",
      "src/verdicts.ts->src/kroger.ts,src/state.ts,src/transport.ts",
      "src/run.ts->src/kroger.ts,src/marks.ts,src/messages.ts,src/state.ts,src/transport.ts,src/verdicts.ts",
      "src/worker.ts->src/marks.ts,src/messages.ts,src/run.ts,src/shape.ts,src/state.ts,src/transport.ts,src/verdicts.ts",
    ]);
    expect([...policy.chromeAllowed]).toEqual([]);
    expect([...policy.fetchAllowed]).toEqual(["src/transport.ts"]);
    expect([...policy.clockAllowed]).toEqual(["src/transport.ts"]);
    expect(sources.size).toBe(Object.keys(policy.deps).length);
    if (process.env.STRYKER_MUTATOR_WORKER === undefined) {
      expect(validateArchitecture(sources)).toEqual([]);
    } else {
      const pureUse =
        "export const all = [Array, Boolean, Error, Infinity, JSON, Map, NaN, Number, Object, Promise, RegExp, Set, String, Symbol, TextDecoder, URL, URLSearchParams, decodeURIComponent, encodeURIComponent, undefined, Date.parse('2026-01-01'), Math.max(1, 2)];\n";
      const synthetic = new Map(Object.keys(policy.deps).map((path) => [path, pureUse]));
      expect(validateArchitecture(synthetic)).toEqual([]);
    }
  });

  it("collects nested directories and non-.ts extensions in sorted order so unlisted files cannot hide", () => {
    const root = mkdtempSync(join(tmpdir(), "arch-scan-"));
    try {
      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(root, "z.ts"), "export const z = 1;\n");
      writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(root, "evil2.mts"), "export const b = fetch('u');\n");
      writeFileSync(join(root, "sub", "evil.ts"), "export const c = Date.now();\n");
      const scanned = collectSourceFiles(root, "src");
      expect([...scanned.keys()]).toEqual([
        "src/a.ts",
        "src/evil2.mts",
        "src/sub/evil.ts",
        "src/z.ts",
      ]);
      const problems = validateArchitecture(scanned, PURE_POLICY);
      expect(problems).toContain(
        "src/evil2.mts: unlisted module; declare its layer in scripts/architecture.ts",
      );
      expect(problems).toContain(
        "src/sub/evil.ts: unlisted module; declare its layer in scripts/architecture.ts",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects dependency cycles in layer definitions", () => {
    expect(findDependencyCycles({ a: ["b"], b: ["c"], c: [] })).toEqual([]);
    expect(findDependencyCycles({ a: ["b"], b: ["a"] })).toEqual(["b -> a"]);
    expect(findDependencyCycles({ a: ["missing"] })).toEqual([]);
  });

  it("allows pure built-ins, Date.parse, safe Math members, and lexically bound names without false positives", () => {
    const source = [
      'import type { Foo } from "./a.ts";',
      'import { type Bar, fetch as localFetch } from "./b.ts";',
      'import localDate from "./c.ts";',
      'import * as localChrome from "./d.ts";',
      'export { setTimeout } from "./e.ts";',
      'export * from "./f.ts";',
      "declare const brand: unique symbol;",
      "type UsesDate = typeof chrome & { readonly [brand]: 1 };",
      "interface UsesTimer { t: typeof setTimeout; f: Foo; b: Bar; }",
      "const obj = { fetch: 1, chrome: 2, Date: 3 };",
      "class Box { public constructor(public x = 1) {} fetch = 1; setTimeout() { return this.x; } static { const s = 1; void s; } }",
      "const namedClass = class Inner { self() { return Inner; } };",
      "const namedFn = function rec(n: number): number { return n > 0 ? rec(n - 1) : 0; };",
      "const safe = obj.fetch + obj.chrome + Date.parse('2026-01-01') + Math.max(1, 2);",
      "const destructured = ([first, ...rest]: number[], { k: val, ...more }: Record<string, number>, def = 1) => { void first; void rest; void val; void more; return def; };",
      "const loops = (xs: number[]) => {",
      "  outer: for (let i = 0; i < xs.length; i += 1) { if (i === 1) continue outer; break outer; }",
      "  for (const x of xs) { switch (x) { case 1: { const c = 1; void c; break; } default: break; } }",
      "  for (const k in obj) { void k; }",
      "  try { throw new Error('e'); } catch (err) { void err; }",
      "};",
      "export default function defFn() { return defFn; }",
      "export { safe, Box, namedClass, namedFn, destructured, loops, localFetch, localDate, localChrome };",
    ].join("\n");
    const facts = extractModuleFacts("src/sample.ts", source);
    expect(facts?.imports).toEqual(["./a.ts", "./b.ts", "./c.ts", "./d.ts", "./e.ts", "./f.ts"]);
    expect([...(facts?.globals ?? [])]).toEqual(["Error"]);
    expect(facts?.violations).toEqual([]);
    expect(extractModuleFacts("src/bad.ts", "const = ;")).toBeUndefined();
  });

  it("blocks every ambient global escape, TS wrapper, dynamic/type import, and scope-shadowing bypass", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['export const x = globalThis.fetch("https://x");', 'forbidden global "globalThis"'],
      ["export const x = self.setTimeout(() => undefined, 1);", 'forbidden global "self"'],
      ["export const x = window.setTimeout(() => undefined, 1);", 'forbidden global "window"'],
      ["export const x = performance.now();", 'forbidden global "performance"'],
      ["export const x = (Date satisfies DateConstructor).now();", 'forbidden global "Date"'],
      ['export const x = globalThis["chrome"];', 'forbidden global "globalThis"'],
      ['export const x = Reflect.get(globalThis, "fetch");', 'forbidden global "Reflect"'],
      ["export const x = navigator.onLine;", 'forbidden global "navigator"'],
      ["export const x = queueMicrotask(() => undefined);", 'forbidden global "queueMicrotask"'],
      ["export const x = AbortSignal.timeout(100);", 'forbidden global "AbortSignal"'],
      ["export const x = Math.random();", 'forbidden global "Math"'],
      ['export const x = Math["random"]();', 'forbidden global "Math"'],
      ["export const x = Math;", 'forbidden global "Math"'],
      ["export const x = crypto.randomUUID();", 'forbidden global "crypto"'],
      ['export const x = new WebSocket("wss://x");', 'forbidden global "WebSocket"'],
      ['export const x = caches.open("x");', 'forbidden global "caches"'],
      ["export const { fetch: grab } = globalThis;", 'forbidden global "globalThis"'],
      ["export const x = (setTimeout satisfies unknown);", 'forbidden global "setTimeout"'],
      ["export const x = (fetch as unknown);", 'forbidden global "fetch"'],
      ["export const x = (chrome!);", 'forbidden global "chrome"'],
      ["export const x = fetch<string>;", 'forbidden global "fetch"'],
      ['export const x = Date["parse"]("2026-01-01");', 'forbidden global "Date"'],
      ["export const x = Date.now();", 'forbidden global "Date"'],
      ["export const x = { fetch };", 'forbidden global "fetch"'],
      ["export { fetch as grabbed };", 'forbidden global "fetch"'],
      ["export const f = (a = fetch('u')) => a;", 'forbidden global "fetch"'],
      [
        "export const f = ({ [fetch('u')]: a }: Record<string, number>) => a;",
        'forbidden global "fetch"',
      ],
      [
        "export const f = (globalThis: number) => globalThis; export const g = () => globalThis;",
        'forbidden global "globalThis"',
      ],
      [
        'import type { globalThis } from "./b.ts"; export const x = globalThis;',
        'forbidden global "globalThis"',
      ],
      [
        'import { type globalThis } from "./b.ts"; export const x = globalThis;',
        'forbidden global "globalThis"',
      ],
      [
        "declare const globalThis: { x: number }; export const y = globalThis.x;",
        'forbidden global "globalThis"',
      ],
      [
        "namespace N { export const x = globalThis; } export { N };",
        'forbidden global "globalThis"',
      ],
      ["enum E { A = Date.now() } export { E };", 'forbidden global "Date"'],
      ["export const x = import(`../scripts/architecture.ts`);", "dynamic import() is forbidden"],
      ["const s = './b.ts'; export const x = import(s);", "dynamic import() is forbidden"],
      ['export const x = import("./b.ts");', "dynamic import() is forbidden"],
      ['export type T = import("./worker.ts").WorkerEnv;', "type-level import() is forbidden"],
      [
        'export const x: import("./worker.ts").WorkerEnv | null = null;',
        "type-level import() is forbidden",
      ],
      [
        'export const f = (a: import("./worker.ts").WorkerEnv) => a;',
        "type-level import() is forbidden",
      ],
      ['import w = require("./worker.ts"); export { w };', "import = require() is forbidden"],
      ["export const x = import.meta.url;", "meta-property is forbidden"],
      ["export const x = (() => 1).constructor;", "constructor property access is forbidden"],
      ['export const x = (() => 1)["constructor"];', "constructor property access is forbidden"],
      ["export const x = { [fetch]: 1 };", 'forbidden global "fetch"'],
      ["for (let i = 0; i < 1; i += 1) { void globalThis; }", 'forbidden global "globalThis"'],
      ["for (let i = 0; globalThis; i += 1) {}", 'forbidden global "globalThis"'],
      ["for (let i = 0; i < 1; globalThis) {}", 'forbidden global "globalThis"'],
      ["for (const x of globalThis) { void x; }", 'forbidden global "globalThis"'],
      ["for (const x in globalThis) { void x; }", 'forbidden global "globalThis"'],
      ["switch (globalThis) { case 1: break; }", 'forbidden global "globalThis"'],
      ["switch (1) { case 1: void globalThis; break; }", 'forbidden global "globalThis"'],
      ["export class C extends globalThis {}", 'forbidden global "globalThis"'],
      ["export class C { [globalThis] = 1; }", 'forbidden global "globalThis"'],
      ["export class C { m() { return globalThis; } }", 'forbidden global "globalThis"'],
      ["export class C { static { void globalThis; } }", 'forbidden global "globalThis"'],
      ["export class C { constructor(public x = globalThis) {} }", 'forbidden global "globalThis"'],
      ["export const f = ([a = globalThis]: unknown[]) => a;", 'forbidden global "globalThis"'],
      [
        "export const f = ({ a = globalThis }: Record<string, unknown>) => a;",
        'forbidden global "globalThis"',
      ],
      [
        "export const f = (...r: import('./worker.ts').WorkerEnv[]) => r;",
        "type-level import() is forbidden",
      ],
      [
        "export const f = ([a]: import('./worker.ts').WorkerEnv[]) => a;",
        "type-level import() is forbidden",
      ],
      [
        "export const f = ({ ...o }: import('./worker.ts').WorkerEnv) => o;",
        "type-level import() is forbidden",
      ],
      [
        "export function f<T = import('./worker.ts').WorkerEnv>(): T | null { return null; }",
        "type-level import() is forbidden",
      ],
      [
        "export function f(): import('./worker.ts').WorkerEnv | null { return null; }",
        "type-level import() is forbidden",
      ],
      [
        "interface I<T> { x?: T; } export class C implements I<import('./worker.ts').WorkerEnv> {}",
        "type-level import() is forbidden",
      ],
      [
        "export class C<T = import('./worker.ts').WorkerEnv> { x: T | null = null; }",
        "type-level import() is forbidden",
      ],
      [
        "export const x = (1 as import('./worker.ts').WorkerEnv);",
        "type-level import() is forbidden",
      ],
      [
        "export const x = [1].map<import('./worker.ts').WorkerEnv>(() => 1);",
        "type-level import() is forbidden",
      ],
      [
        "export class C { p: import('./worker.ts').WorkerEnv | null = null; }",
        "type-level import() is forbidden",
      ],
      [
        "export const f = (a: number, ...r: unknown[]) => { void a; void r; return globalThis; };",
        'forbidden global "globalThis"',
      ],
      [
        "export const f = ({ ...o }: Record<string, unknown>) => { void o; return globalThis; };",
        'forbidden global "globalThis"',
      ],
      [
        "export class C { constructor(public x: import('./worker.ts').WorkerEnv) {} }",
        "type-level import() is forbidden",
      ],
      ["export const x = (<unknown>Date);", 'forbidden global "Date"'],
      ["try { void 0; } catch (e) { void e; void globalThis; }", 'forbidden global "globalThis"'],
      ["export const x = parse(Date);", 'forbidden global "Date"'],
      ["export const x = Date.max;", 'forbidden global "Date"'],
      ["export const x = obj.max;", 'forbidden global "obj"'],
      ["export const x = parse(Math);", 'forbidden global "Math"'],
    ];

    const policy: BoundaryPolicy = {
      deps: { "src/a.ts": ["src/b.ts"], "src/b.ts": [] },
      chromeAllowed: new Set(),
      fetchAllowed: new Set(),
      clockAllowed: new Set(),
    };
    for (const [snippet, expected] of cases) {
      const problems = validateArchitecture(
        new Map([
          ["src/a.ts", snippet],
          ["src/b.ts", "export type globalThis = number;"],
        ]),
        policy,
      );
      expect(problems, snippet).toEqual(
        expect.arrayContaining([expect.stringContaining(expected)]),
      );
    }
    const sortedGlobals = validateArchitecture(
      new Map([["src/a.ts", "export const x = [window, globalThis];"]]),
      PURE_POLICY,
    );
    expect(sortedGlobals).toEqual([
      'src/a.ts: forbidden global "globalThis"',
      'src/a.ts: forbidden global "window"',
    ]);
    const validExports = validateArchitecture(
      new Map([
        [
          "src/a.ts",
          [
            "export const v = 1;",
            "export function fn() { return fn; }",
            "export class K { constructor(public p = 1) { void p; } m() { return K; } static { const s = 1; void s; } }",
            "export default class D { m() { return D; } }",
            "enum E { A = 1 }",
            "namespace N { export const x = 1; }",
            "const sw = (n: number) => { switch (n) { case 1: const sc = 1; return sc; default: return 0; } };",
            "const rest = (...args: number[]) => args.length;",
            "export const use = [v, fn, K, D, E, N, sw, rest];",
          ].join("\n"),
        ],
      ]),
      PURE_POLICY,
    );
    expect(validExports).toEqual([]);
  });

  it("enforces dependency layers, allowed capability sets, missing files, cycles, and parse errors", () => {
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
    expect(problems).toContain('src/a.ts: forbidden global "chrome"');
    expect(problems).toContain('src/b.ts: forbidden global "fetch"');
    expect(problems).toContain('src/b.ts: forbidden global "setTimeout"');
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
        new Map([
          [
            "src/a.ts",
            'export const x = [chrome, fetch("u"), AbortSignal.timeout(1), location.href, DOMException, setTimeout, clearTimeout, Date.now()];',
          ],
        ]),
        allowedPolicy,
      ),
    ).toEqual([]);

    const validDownward = validateArchitecture(
      new Map([
        ["src/a.ts", "export const a = 1;"],
        ["src/b.ts", 'import { a } from "./a.ts"; export { a };'],
      ]),
      policy,
    );
    expect(validDownward).toEqual([]);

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
