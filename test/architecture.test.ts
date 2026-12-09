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
      "src/view.ts->src/state.ts",
      "src/popup.ts->src/messages.ts,src/shape.ts,src/state.ts,src/view.ts",
      "src/popup-render.ts->src/shape.ts,src/view.ts",
      "src/background.ts->src/marks.ts,src/messages.ts,src/worker.ts",
      "src/popup-page.ts->src/messages.ts,src/popup-render.ts,src/popup.ts,src/shape.ts,src/state.ts",
    ]);
    expect([...policy.chromeAllowed]).toEqual(["src/background.ts", "src/popup-page.ts"]);
    expect([...policy.fetchAllowed]).toEqual(["src/transport.ts"]);
    expect([...policy.clockAllowed]).toEqual([
      "src/transport.ts",
      "src/background.ts",
      "src/popup-page.ts",
    ]);
    expect([...(policy.domAllowed ?? [])]).toEqual(["src/popup-page.ts"]);
    expect(sources.size).toBe(Object.keys(policy.deps).length);
    if (process.env.STRYKER_MUTATOR_WORKER === undefined) {
      expect(validateArchitecture(sources)).toEqual([]);
    } else {
      const pureUse = [
        "export const all = (x: unknown) => [",
        "  Infinity, NaN, undefined,",
        '  Boolean(x), Number(x), String(x), decodeURIComponent("a"), encodeURIComponent("a"),',
        '  new Error("e"), new Map(), new Promise(() => undefined), new RegExp("a"), new Set(),',
        '  new TextDecoder(), new URL("https://x"), new URLSearchParams(),',
        "  x instanceof Error, x instanceof Map, x instanceof RegExp, x instanceof Set, x instanceof URL,",
        '  Array.isArray(x), Date.parse("2026-01-01"), new Intl.DateTimeFormat(), new Intl.NumberFormat(), JSON.parse("{}"), JSON.stringify({}),',
        "  Math.abs(1), Math.ceil(1), Math.floor(1), Math.max(1, 2), Math.min(1, 2), Math.round(1), Math.trunc(1),",
        '  Number.NaN, Number.isFinite(1), Number.isInteger(1), Number.isNaN(1), Number.isSafeInteger(1), Number.parseFloat("1"), Number.parseInt("1", 10),',
        '  Object.entries({}), Object.fromEntries([]), Object.hasOwn({}, "a"), Object.is(1, 1), Object.keys({}), Object.values({}),',
        "  Promise.all([]), Promise.allSettled([]), Promise.race([]), Promise.reject(1), Promise.resolve(1), Promise.withResolvers(),",
        '  URL.parse("https://x"),',
        "];",
      ].join("\n");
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

  it("allows pure built-ins, allowed members, and lexically bound names without false positives", () => {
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
    expect(facts?.globals).toEqual([
      { name: "Date", kind: "member", member: "parse", mutated: false },
      { name: "Math", kind: "member", member: "max", mutated: false },
      { name: "Error", kind: "new", member: null, mutated: false },
    ]);
    expect(facts?.violations).toEqual([]);
    expect(extractModuleFacts("src/bad.ts", "const = ;")).toBeUndefined();
  });

  it("blocks ambient global escapes, global mutations, TS wrappers, decorators, namespaces, enums, and constructor access", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['export const x = globalThis.fetch("https://x");', 'forbidden global "globalThis.fetch"'],
      [
        "export const x = self.setTimeout(() => undefined, 1);",
        'forbidden global "self.setTimeout"',
      ],
      [
        "export const x = window.setTimeout(() => undefined, 1);",
        'forbidden global "window.setTimeout"',
      ],
      ["export const x = performance.now();", 'forbidden global "performance.now"'],
      ["export const x = (Date satisfies DateConstructor).now();", 'forbidden global "Date"'],
      ['export const x = globalThis["chrome"];', 'forbidden global "globalThis"'],
      ['export const x = Reflect.get(globalThis, "fetch");', 'forbidden global "Reflect.get"'],
      ["export const x = navigator.onLine;", 'forbidden global "navigator.onLine"'],
      ["export const x = queueMicrotask(() => undefined);", 'forbidden global "queueMicrotask"'],
      ["export const x = AbortSignal.timeout(100);", 'forbidden global "AbortSignal.timeout"'],
      ["export const x = Math.random();", 'forbidden global "Math.random"'],
      ['export const x = Math["random"]();', 'forbidden global "Math"'],
      ["export const x = Math;", 'forbidden global "Math"'],
      ["export const x = Math.valueOf().random();", 'forbidden global "Math.valueOf"'],
      [
        'export const x = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => 1), "c");',
        'forbidden global "Object.getOwnPropertyDescriptor"',
      ],
      [
        "export const x = Object.getPrototypeOf(() => 1);",
        'forbidden global "Object.getPrototypeOf"',
      ],
      [
        'export const x = Object.defineProperty({}, "a", {});',
        'forbidden global "Object.defineProperty"',
      ],
      ["export const x = Object.assign({}, {});", 'forbidden global "Object.assign"'],
      ["export const x = Object;", 'forbidden global "Object"'],
      ["export const x = Boolean;", 'forbidden global "Boolean"'],
      ["export const x = Array.prototype;", 'forbidden global "Array.prototype"'],
      ["export const x = URL.createObjectURL;", 'forbidden global "URL.createObjectURL"'],
      ["export class E extends Error {}", 'forbidden global "Error"'],
      ["export const x = Date();", 'forbidden global "Date"'],
      ["export const x = new Date();", 'forbidden global "Date"'],
      ["export const x = 1 + Error;", 'forbidden global "Error"'],
      ["export const x = Error instanceof Map;", 'forbidden global "Error"'],
      [
        "export const x = (e: unknown) => e instanceof DOMException;",
        'forbidden global "DOMException"',
      ],
      ["export const x = (e: unknown) => e instanceof WebSocket;", 'forbidden global "WebSocket"'],
      ["export const x = Math[globalThis];", 'forbidden global "globalThis"'],
      ["Math.round = () => 0;", 'mutating global "Math.round" is forbidden'],
      [
        "(Math.max as unknown as { foo: number }).foo = 1;",
        'mutating global "Math.max" is forbidden',
      ],
      ["(Math.max).foo = 1;", 'mutating global "Math.max" is forbidden'],
      ["(Math?.max).foo = 1;", 'mutating global "Math.max" is forbidden'],
      ["Math.max.foo = 1;", 'mutating global "Math.max" is forbidden'],
      ["delete Math.max;", 'mutating global "Math.max" is forbidden'],
      ["Math.max++;", 'mutating global "Math.max" is forbidden'],
      ["Math = {};", 'mutating global "Math" is forbidden'],
      ["({ a: Math.round } = { a: () => 0 });", 'mutating global "Math.round" is forbidden'],
      ["[Math.round] = [() => 0];", 'mutating global "Math.round" is forbidden'],
      ["for (Math.round of [() => 0]) {}", 'mutating global "Math.round" is forbidden'],
      ["for (globalThis in {}) {}", 'mutating global "globalThis" is forbidden'],
      ["Error.stackTraceLimit = 0;", 'mutating global "Error.stackTraceLimit" is forbidden'],
      ["export const x = crypto.randomUUID();", 'forbidden global "crypto.randomUUID"'],
      ['export const x = new WebSocket("wss://x");', 'forbidden global "WebSocket"'],
      ['export const x = caches.open("x");', 'forbidden global "caches.open"'],
      ["export const { fetch: grab } = globalThis;", 'forbidden global "globalThis"'],
      ["export const x = (setTimeout satisfies unknown);", 'forbidden global "setTimeout"'],
      ["export const x = (fetch as unknown);", 'forbidden global "fetch"'],
      ["export const x = (chrome!);", 'forbidden global "chrome"'],
      ["export const x = fetch<string>;", 'forbidden global "fetch"'],
      ['export const x = Date["parse"]("2026-01-01");', "computed property access is forbidden"],
      ["export const x = Date.now();", 'forbidden global "Date.now"'],
      ["export const x = { fetch };", 'forbidden global "fetch"'],
      ["export { fetch as grabbed };", 'forbidden global "fetch"'],
      ["export const f = (a = fetch('u')) => a;", 'forbidden global "fetch"'],
      [
        "export const f = ({ [fetch('u')]: a }: Record<string, number>) => a;",
        "computed destructuring key is forbidden",
      ],
      [
        "export const f = ({ [fetch('u')]: a }: Record<string, number>) => a;",
        'forbidden global "fetch"',
      ],
      [
        'export const f = (o: Record<string, unknown>) => { const k = ["construct", "or"].join(""); return o[k]; };',
        "computed property access is forbidden",
      ],
      [
        'export const f = (o: Record<string, unknown>) => { const k = ["__proto", "__"].join(""); const { [k]: p } = o; return p; };',
        "computed destructuring key is forbidden",
      ],
      [
        "export const f = (o: Record<string, unknown>) => o[/constructor/.source];",
        "computed property access is forbidden",
      ],
      ["export const x = ({}).__proto__;", "__proto__ property access is forbidden"],
      ["export const x = (() => 1).prototype;", "prototype property access is forbidden"],
      ["export const x = { __proto__: {} };", "__proto__ property definition is forbidden"],
      ['export const x = { "__proto__": {} };', "__proto__ property definition is forbidden"],
      ["const { __proto__: p } = {}; export { p };", "__proto__ property access is forbidden"],
      ["const { prototype: p } = () => 1; export { p };", "prototype property access is forbidden"],
      ["export = chrome.runtime.id;", "export = is forbidden"],
      [
        "export abstract class C { abstract [globalThis]: number; }",
        'forbidden global "globalThis"',
      ],
      [
        "export abstract class C { abstract [globalThis](): void; }",
        'forbidden global "globalThis"',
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
        'forbidden global "globalThis.x"',
      ],
      ["declare class Date {} export const y = Date.now();", 'forbidden global "Date.now"'],
      ["declare function fetch(): void; export const y = fetch();", 'forbidden global "fetch"'],
      [
        "namespace Date {} export const x = Date.now();",
        "namespace/module declaration is forbidden",
      ],
      ["namespace Date {} export const x = Date.now();", 'forbidden global "Date.now"'],
      ["enum E { A = 1 } export { E };", "enum declaration is forbidden"],
      ["const d = (t: unknown) => t; @d export class C {}", "decorator is forbidden"],
      [
        "const d = (t: unknown) => t; export class C { @d m() { return 1; } }",
        "decorator is forbidden",
      ],
      ["const d = (t: unknown) => t; export class C { @d x = 1; }", "decorator is forbidden"],
      [
        "const d = (t: unknown) => t; export class C { m(@d x: number) { return x; } }",
        "decorator is forbidden",
      ],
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
      [
        "class Base<T> { x?: T; } export class Derived extends Base<import('./worker.ts').WorkerEnv> {}",
        "type-level import() is forbidden",
      ],
      ['import w = require("./worker.ts"); export { w };', "import = require() is forbidden"],
      ["export const x = import.meta.url;", "meta-property is forbidden"],
      ["export const x = (() => 1).constructor;", "constructor property access is forbidden"],
      ['export const x = (() => 1)["constructor"];', "constructor/prototype literal is forbidden"],
      ["export const x = (() => 1)[`constructor`];", "constructor/prototype literal is forbidden"],
      [
        "const { constructor: made }: { constructor: unknown } = () => 0; export { made };",
        "constructor property access is forbidden",
      ],
      [
        'const { "constructor": made }: { constructor: unknown } = () => 0; export { made };',
        "constructor property access is forbidden",
      ],
      ['export const x = "constructor";', "constructor/prototype literal is forbidden"],
      ['export const x = "__proto__";', "constructor/prototype literal is forbidden"],
      ["export const x = `prototype`;", "constructor/prototype literal is forbidden"],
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
      ["export const x = Date.max;", 'forbidden global "Date.max"'],
      ["export const x = obj.max;", 'forbidden global "obj.max"'],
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
            "export class K { accessor a = 1; constructor(public p = 1) { void p; } m() { return K; } static { const s = 1; void s; } }",
            "export default class D { m() { return D; } }",
            "const sw = (n: number) => { switch (n) { case 1: const sc = 1; return sc; default: return 0; } };",
            "const rest = (...args: number[]) => args.length;",
            "let localA = 0;",
            "({ a: localA = Math.min(1, 2) } = { a: 3 });",
            "const opt = Math?.max(1, 2);",
            "const keyed = { [Math.max(1, 2)]: 1, 0: 2 };",
            "export const use = [v, fn, K, D, sw, rest, localA, opt, keyed];",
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
    expect(problems).toContain('src/a.ts: forbidden global "chrome.tabs"');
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
      domAllowed: new Set(["src/a.ts"]),
    };
    expect(
      validateArchitecture(
        new Map([
          [
            "src/a.ts",
            'export const x = (e: unknown, cb: () => void) => [chrome.storage, navigator.onLine, performance.now(), crypto.randomUUID(), document.getElementById("view"), document.activeElement, window.addEventListener("pagehide", cb), e instanceof Node, e instanceof Element, e instanceof HTMLElement, e instanceof HTMLTemplateElement, new Intl.DateTimeFormat("en-US"), fetch("u"), AbortSignal.timeout(1), location.href, location.origin, e instanceof DOMException, setTimeout(cb, 1), clearTimeout(1), Date.now(), new Date()];',
          ],
        ]),
        allowedPolicy,
      ),
    ).toEqual([]);
    expect(
      validateArchitecture(
        new Map([
          [
            "src/a.ts",
            'location.href = "x"; export const y = (e: unknown) => [chrome, chrome["storage"], navigator.userAgent, performance.mark("x"), crypto.subtle, document.cookie, window.eval, DOMException, AbortSignal.abort(), Date(), Date.UTC(2026), location.pathname, foo.href, foo.timeout, foo.now, new WebSocket("x"), e instanceof WebSocket];',
          ],
        ]),
        allowedPolicy,
      ),
    ).toEqual([
      "src/a.ts: computed property access is forbidden",
      'src/a.ts: forbidden global "AbortSignal.abort"',
      'src/a.ts: forbidden global "DOMException"',
      'src/a.ts: forbidden global "Date"',
      'src/a.ts: forbidden global "Date.UTC"',
      'src/a.ts: forbidden global "WebSocket"',
      'src/a.ts: forbidden global "chrome"',
      'src/a.ts: forbidden global "crypto.subtle"',
      'src/a.ts: forbidden global "document.cookie"',
      'src/a.ts: forbidden global "foo.href"',
      'src/a.ts: forbidden global "foo.now"',
      'src/a.ts: forbidden global "foo.timeout"',
      'src/a.ts: forbidden global "location.pathname"',
      'src/a.ts: forbidden global "navigator.userAgent"',
      'src/a.ts: forbidden global "performance.mark"',
      'src/a.ts: forbidden global "window.eval"',
      'src/a.ts: mutating global "location.href" is forbidden',
    ]);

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

    const annexBAndAbstract = validateArchitecture(
      new Map([
        [
          "src/a.ts",
          [
            "export const f = (o: Record<string, unknown>) => [",
            "  o.__lookupGetter__,",
            "  o.__lookupSetter__,",
            "  o.__defineGetter__,",
            "  o.__defineSetter__,",
            "];",
            "export abstract class C { abstract accessor [globalThis]: number; }",
          ].join("\n"),
        ],
        ["src/b.ts", "export const b = 1;"],
      ]),
      policy,
    );
    expect(annexBAndAbstract).toEqual([
      "src/a.ts: __lookupGetter__ property access is forbidden",
      "src/a.ts: __lookupSetter__ property access is forbidden",
      "src/a.ts: __defineGetter__ property access is forbidden",
      "src/a.ts: __defineSetter__ property access is forbidden",
      'src/a.ts: forbidden global "globalThis"',
    ]);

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
