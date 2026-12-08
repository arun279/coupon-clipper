import { dirname, posix } from "node:path";
import { parseSync } from "oxc-parser";
import { isObject } from "../src/shape.ts";

export interface BoundaryPolicy {
  readonly deps: Readonly<Record<string, readonly string[]>>;
  readonly chromeAllowed: ReadonlySet<string>;
  readonly fetchAllowed: ReadonlySet<string>;
  readonly clockAllowed: ReadonlySet<string>;
}

export const defaultPolicy = (): BoundaryPolicy => ({
  deps: {
    "src/shape.ts": [],
    "src/marks.ts": [],
    "src/kroger.ts": ["src/shape.ts"],
    "src/messages.ts": ["src/shape.ts"],
    "src/state.ts": ["src/kroger.ts", "src/marks.ts", "src/shape.ts"],
    "src/transport.ts": ["src/kroger.ts", "src/shape.ts"],
    "src/verdicts.ts": ["src/kroger.ts", "src/state.ts", "src/transport.ts"],
    "src/run.ts": [
      "src/kroger.ts",
      "src/marks.ts",
      "src/messages.ts",
      "src/state.ts",
      "src/transport.ts",
      "src/verdicts.ts",
    ],
    "src/worker.ts": [
      "src/marks.ts",
      "src/messages.ts",
      "src/run.ts",
      "src/shape.ts",
      "src/state.ts",
      "src/transport.ts",
      "src/verdicts.ts",
    ],
  },
  chromeAllowed: new Set(),
  fetchAllowed: new Set(["src/transport.ts"]),
  clockAllowed: new Set(["src/transport.ts"]),
});

const clockGlobals = (): readonly string[] => [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
];

const skipNodeTypes = (): ReadonlySet<string> =>
  new Set([
    "ImportSpecifier",
    "ImportDefaultSpecifier",
    "ImportNamespaceSpecifier",
    "ExportSpecifier",
  ]);

interface ModuleFacts {
  readonly imports: readonly string[];
  readonly globals: ReadonlySet<string>;
}

const isSkippedPropertyKey = (
  parent: Record<string, unknown> | undefined,
  key: string,
): boolean => {
  const type = parent?.type;
  if (type === "MemberExpression" && key === "property" && parent?.computed === false) {
    return true;
  }
  return (
    (type === "Property" || type === "PropertyDefinition" || type === "MethodDefinition") &&
    key === "key" &&
    parent?.computed === false
  );
};

const readSpecifier = (node: Record<string, unknown>): string | undefined => {
  const source = node.source;
  if (!isObject(source) || typeof source.value !== "string") {
    return undefined;
  }
  return source.value;
};

const isPureDateParse = (
  node: Record<string, unknown>,
  parent: Record<string, unknown> | undefined,
  key: string,
): boolean =>
  node.name === "Date" &&
  parent?.type === "MemberExpression" &&
  key === "object" &&
  parent.computed === false &&
  isObject(parent.property) &&
  parent.property.name === "parse";

interface WalkContext {
  readonly imports: string[];
  readonly globals: Set<string>;
  readonly watched: ReadonlySet<string>;
  readonly skipped: ReadonlySet<string>;
}

const walkAst = (
  node: unknown,
  parent: Record<string, unknown> | undefined,
  keyInParent: string,
  ctx: WalkContext,
) => {
  if (Array.isArray(node)) {
    for (const item of node) {
      walkAst(item, parent, keyInParent, ctx);
    }
    return;
  }
  if (!isObject(node)) {
    return;
  }
  const type = typeof node.type === "string" ? node.type : "";
  if (type.startsWith("TS") || ctx.skipped.has(type)) {
    return;
  }
  if (
    type === "ImportDeclaration" ||
    type === "ExportNamedDeclaration" ||
    type === "ExportAllDeclaration" ||
    type === "ImportExpression"
  ) {
    const spec = readSpecifier(node);
    if (spec !== undefined) {
      ctx.imports.push(spec);
    }
  }
  if (
    type === "Identifier" &&
    typeof node.name === "string" &&
    ctx.watched.has(node.name) &&
    !isSkippedPropertyKey(parent, keyInParent) &&
    !isPureDateParse(node, parent, keyInParent)
  ) {
    ctx.globals.add(node.name);
  }
  for (const [key, value] of Object.entries(node)) {
    walkAst(value, node, key, ctx);
  }
};

export const extractModuleFacts = (path: string, source: string): ModuleFacts | undefined => {
  const { program, errors } = parseSync(path, source);
  if (errors.length > 0) {
    return undefined;
  }
  const ctx: WalkContext = {
    imports: [],
    globals: new Set(),
    watched: new Set(["chrome", "fetch", ...clockGlobals()]),
    skipped: skipNodeTypes(),
  };
  walkAst(program, undefined, "", ctx);
  return { imports: ctx.imports, globals: ctx.globals };
};

export const findDependencyCycles = (
  deps: Readonly<Record<string, readonly string[]>>,
): string[] => {
  const state = new Map<string, 1 | 2>();
  const cycles: string[] = [];
  const visit = (node: string) => {
    state.set(node, 1);
    for (const next of deps[node] ?? []) {
      const nextState = state.get(next);
      if (nextState === 1) {
        cycles.push(`${node} -> ${next}`);
      } else if (nextState === undefined) {
        visit(next);
      }
    }
    state.set(node, 2);
  };
  for (const node of Object.keys(deps)) {
    if (state.get(node) === undefined) {
      visit(node);
    }
  }
  return cycles;
};

const checkGlobals = (
  path: string,
  globals: ReadonlySet<string>,
  policy: BoundaryPolicy,
): string[] => {
  const problems: string[] = [];
  if (globals.has("chrome") && !policy.chromeAllowed.has(path)) {
    problems.push(`${path}: direct chrome global is forbidden`);
  }
  if (globals.has("fetch") && !policy.fetchAllowed.has(path)) {
    problems.push(`${path}: direct fetch global is forbidden`);
  }
  for (const name of clockGlobals()) {
    if (globals.has(name) && !policy.clockAllowed.has(path)) {
      problems.push(`${path}: direct ${name} global is forbidden`);
    }
  }
  return problems;
};

const resolveRelative = (fromPath: string, specifier: string): string | undefined =>
  specifier.startsWith(".") ? posix.normalize(posix.join(dirname(fromPath), specifier)) : undefined;

const checkFile = (path: string, source: string, policy: BoundaryPolicy): string[] => {
  const allowed = policy.deps[path];
  if (allowed === undefined) {
    return [`${path}: unlisted module; declare its layer in scripts/architecture.ts`];
  }
  const facts = extractModuleFacts(path, source);
  if (facts === undefined) {
    return [`${path}: failed to parse`];
  }
  const importProblems = facts.imports.flatMap((specifier) => {
    const resolved = resolveRelative(path, specifier);
    if (resolved === undefined || !allowed.includes(resolved)) {
      return [`${path}: forbidden import "${specifier}"`];
    }
    return [];
  });
  return [...importProblems, ...checkGlobals(path, facts.globals, policy)];
};

export const validateArchitecture = (
  sources: ReadonlyMap<string, string>,
  policy: BoundaryPolicy = defaultPolicy(),
): string[] => {
  const cycleProblems = findDependencyCycles(policy.deps).map(
    (edge) => `dependency cycle detected: ${edge}`,
  );
  const missingDeclared = Object.keys(policy.deps)
    .filter((path) => !sources.has(path))
    .map((path) => `${path}: declared in scripts/architecture.ts but missing from src/`);
  const fileProblems = [...sources.entries()].flatMap(([path, source]) =>
    checkFile(path, source, policy),
  );
  return [...cycleProblems, ...missingDeclared, ...fileProblems];
};
