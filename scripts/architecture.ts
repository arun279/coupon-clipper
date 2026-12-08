import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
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

const pureGlobals = (): ReadonlySet<string> =>
  new Set([
    "Array",
    "Boolean",
    "Error",
    "Infinity",
    "JSON",
    "Map",
    "NaN",
    "Number",
    "Object",
    "Promise",
    "RegExp",
    "Set",
    "String",
    "Symbol",
    "TextDecoder",
    "URL",
    "URLSearchParams",
    "decodeURIComponent",
    "encodeURIComponent",
    "undefined",
  ]);

const fetchGlobals = (): readonly string[] => ["fetch", "AbortSignal", "location", "DOMException"];

const clockGlobals = (): readonly string[] => ["setTimeout", "clearTimeout", "Date"];

const chromeGlobals = (): readonly string[] => ["chrome"];

const tsExpressionWrappers = (): ReadonlySet<string> =>
  new Set([
    "TSSatisfiesExpression",
    "TSAsExpression",
    "TSTypeAssertion",
    "TSNonNullExpression",
    "TSInstantiationExpression",
  ]);

const namedDeclTypes = (): ReadonlySet<string> =>
  new Set(["FunctionDeclaration", "ClassDeclaration", "TSEnumDeclaration", "TSModuleDeclaration"]);

export const collectSourceFiles = (
  rootDir: string,
  prefix = rootDir.replace(/\\/g, "/"),
): Map<string, string> => {
  const result = new Map<string, string>();
  const visit = (dir: string, rel: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const posixPath = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(fullPath, posixPath);
      } else {
        result.set(posixPath, readFileSync(fullPath, "utf8"));
      }
    }
  };
  visit(rootDir, prefix);
  return result;
};

export interface ModuleFacts {
  readonly imports: readonly string[];
  readonly globals: ReadonlySet<string>;
  readonly violations: readonly string[];
}

type AstNode = Record<string, unknown>;

interface WalkContext {
  readonly imports: string[];
  readonly globals: Set<string>;
  readonly violations: string[];
  readonly scopes: ReadonlySet<string>[];
  readonly wrappers: ReadonlySet<string>;
}

const nodesOf = (value: unknown): AstNode[] => (Array.isArray(value) ? value.filter(isObject) : []);

const isBound = (name: string, scopes: readonly ReadonlySet<string>[]): boolean =>
  scopes.some((scope) => scope.has(name));

const isAllowedMemberGlobal = (name: string, memberParent: AstNode | undefined): boolean => {
  if (
    memberParent === undefined ||
    memberParent.computed !== false ||
    !isObject(memberParent.property)
  ) {
    return false;
  }
  if (name === "Date") {
    return memberParent.property.name === "parse";
  }
  return name === "Math" && memberParent.property.name !== "random";
};

const readSpecifier = (node: AstNode): string | undefined =>
  isObject(node.source) && typeof node.source.value === "string" ? node.source.value : undefined;

const addIdName = (node: unknown, out: Set<string>) => {
  if (isObject(node) && typeof node.name === "string") {
    out.add(node.name);
  }
};

const collectPatternNames = (node: unknown, out: Set<string>) => {
  if (!isObject(node)) {
    return;
  }
  if (node.type === "Identifier") {
    addIdName(node, out);
  } else if (node.type === "RestElement") {
    collectPatternNames(node.argument, out);
  } else if (node.type === "AssignmentPattern") {
    collectPatternNames(node.left, out);
  } else if (node.type === "TSParameterProperty") {
    collectPatternNames(node.parameter, out);
  } else if (node.type === "ArrayPattern") {
    for (const element of nodesOf(node.elements)) {
      collectPatternNames(element, out);
    }
  } else {
    for (const prop of nodesOf(node.properties)) {
      collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
    }
  }
};

const collectImportBindings = (node: AstNode, out: Set<string>) => {
  if (node.importKind === "type") {
    return;
  }
  for (const spec of nodesOf(node.specifiers)) {
    if (spec.importKind !== "type") {
      addIdName(spec.local, out);
    }
  }
};

const collectDeclBindings = (node: unknown, out: Set<string>) => {
  if (!isObject(node) || node.declare === true) {
    return;
  }
  for (const decl of nodesOf(node.declarations)) {
    collectPatternNames(decl.id, out);
  }
  if (typeof node.type === "string" && namedDeclTypes().has(node.type)) {
    addIdName(node.id, out);
  } else if (node.type === "ImportDeclaration") {
    collectImportBindings(node, out);
  } else if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
    collectDeclBindings(node.declaration, out);
  }
};

const collectBlockBindings = (items: readonly AstNode[]): Set<string> => {
  const out = new Set<string>();
  for (const item of items) {
    collectDeclBindings(item, out);
  }
  return out;
};

const scanTypeImports = (node: unknown, ctx: WalkContext) => {
  if (Array.isArray(node)) {
    for (const item of node) {
      scanTypeImports(item, ctx);
    }
    return;
  }
  if (!isObject(node)) {
    return;
  }
  if (node.type === "TSImportType") {
    ctx.violations.push("type-level import() is forbidden");
  }
  for (const value of Object.values(node)) {
    scanTypeImports(value, ctx);
  }
};

const walkObjectPattern = (properties: readonly AstNode[], ctx: WalkContext) => {
  for (const prop of properties) {
    if (prop.type === "RestElement") {
      walkPattern(prop.argument, ctx);
    } else {
      if (prop.computed === true) {
        walkNode(prop.key, ctx);
      }
      walkPattern(prop.value, ctx);
    }
  }
};

const walkPattern = (node: unknown, ctx: WalkContext) => {
  if (!isObject(node)) {
    return;
  }
  scanTypeImports(node.typeAnnotation, ctx);
  if (node.type === "RestElement") {
    walkPattern(node.argument, ctx);
  } else if (node.type === "AssignmentPattern") {
    walkPattern(node.left, ctx);
    walkNode(node.right, ctx);
  } else if (node.type === "TSParameterProperty") {
    walkPattern(node.parameter, ctx);
  } else if (node.type === "ArrayPattern") {
    for (const element of nodesOf(node.elements)) {
      walkPattern(element, ctx);
    }
  } else if (node.type === "ObjectPattern") {
    walkObjectPattern(nodesOf(node.properties), ctx);
  }
};

const withScope = (bindings: ReadonlySet<string>, ctx: WalkContext, fn: () => void) => {
  ctx.scopes.push(bindings);
  fn();
  ctx.scopes.pop();
};

const walkFunction = (node: AstNode, ctx: WalkContext) => {
  const scope = new Set<string>();
  if (node.type === "FunctionExpression") {
    addIdName(node.id, scope);
  }
  const params = nodesOf(node.params);
  for (const param of params) {
    collectPatternNames(param, scope);
  }
  scanTypeImports(node.typeParameters, ctx);
  scanTypeImports(node.returnType, ctx);
  withScope(scope, ctx, () => {
    for (const param of params) {
      walkPattern(param, ctx);
    }
    walkNode(node.body, ctx);
  });
};

const walkScopedLoop = (node: AstNode, ctx: WalkContext) => {
  const scope = new Set<string>();
  collectDeclBindings(node.type === "ForStatement" ? node.init : node.left, scope);
  withScope(scope, ctx, () => {
    if (node.type === "ForStatement") {
      walkNode(node.init, ctx);
      walkNode(node.test, ctx);
      walkNode(node.update, ctx);
    } else {
      walkNode(node.left, ctx);
      walkNode(node.right, ctx);
    }
    walkNode(node.body, ctx);
  });
};

const walkSwitch = (node: AstNode, ctx: WalkContext) => {
  walkNode(node.discriminant, ctx);
  const cases = nodesOf(node.cases);
  const scope = new Set<string>();
  for (const item of cases) {
    for (const stmt of nodesOf(item.consequent)) {
      collectDeclBindings(stmt, scope);
    }
  }
  withScope(scope, ctx, () => {
    walkNode(cases, ctx);
  });
};

const walkMember = (node: AstNode, ctx: WalkContext) => {
  walkNode(node.object, ctx, node);
  if (node.computed === true) {
    walkNode(node.property, ctx);
    if (isObject(node.property) && node.property.value === "constructor") {
      ctx.violations.push("constructor property access is forbidden");
    }
  } else if (isObject(node.property) && node.property.name === "constructor") {
    ctx.violations.push("constructor property access is forbidden");
  }
};

const walkKeyedMember = (node: AstNode, ctx: WalkContext) => {
  if (node.computed === true) {
    walkNode(node.key, ctx);
  }
  walkNode(node.value, ctx);
  scanTypeImports(node.typeAnnotation, ctx);
};

const walkTsNode = (node: AstNode, type: string, ctx: WalkContext) => {
  if (type === "TSImportEqualsDeclaration") {
    ctx.violations.push("import = require() is forbidden");
  } else if (ctx.wrappers.has(type)) {
    walkNode(node.expression, ctx);
    scanTypeImports(node.typeAnnotation, ctx);
    scanTypeImports(node.typeArguments, ctx);
  } else if ((type === "TSEnumDeclaration" || type === "TSModuleDeclaration") && !node.declare) {
    walkNode(node.body, ctx);
  } else if (type === "TSModuleBlock") {
    const body = nodesOf(node.body);
    withScope(collectBlockBindings(body), ctx, () => walkNode(body, ctx));
  } else if (type === "TSEnumBody") {
    walkNode(node.members, ctx);
  } else if (type === "TSEnumMember") {
    walkNode(node.initializer, ctx);
  } else {
    scanTypeImports(node, ctx);
  }
};

const walkSpecial = (
  node: AstNode,
  type: string,
  memberParent: AstNode | undefined,
  ctx: WalkContext,
): boolean => {
  if (type === "Identifier") {
    if (
      typeof node.name === "string" &&
      !isBound(node.name, ctx.scopes) &&
      !isAllowedMemberGlobal(node.name, memberParent)
    ) {
      ctx.globals.add(node.name);
    }
    scanTypeImports(node.typeAnnotation, ctx);
    return true;
  }
  if (type === "MemberExpression") {
    walkMember(node, ctx);
    return true;
  }
  if (type === "VariableDeclarator") {
    walkPattern(node.id, ctx);
    walkNode(node.init, ctx);
    return true;
  }
  if (type === "Property" || type === "PropertyDefinition" || type === "MethodDefinition") {
    walkKeyedMember(node, ctx);
    return true;
  }
  if (type === "LabeledStatement") {
    walkNode(node.body, ctx);
    return true;
  }
  return type === "BreakStatement" || type === "ContinueStatement";
};

const walkScoped = (node: AstNode, type: string, ctx: WalkContext): boolean => {
  if (type === "Program" || type === "BlockStatement" || type === "StaticBlock") {
    const body = nodesOf(node.body);
    withScope(collectBlockBindings(body), ctx, () => walkNode(body, ctx));
    return true;
  }
  if (
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression"
  ) {
    walkFunction(node, ctx);
    return true;
  }
  if (type === "ForStatement" || type === "ForInStatement" || type === "ForOfStatement") {
    walkScopedLoop(node, ctx);
    return true;
  }
  if (type === "SwitchStatement") {
    walkSwitch(node, ctx);
    return true;
  }
  if (type === "CatchClause") {
    const scope = new Set<string>();
    collectPatternNames(node.param, scope);
    withScope(scope, ctx, () => {
      walkPattern(node.param, ctx);
      walkNode(node.body, ctx);
    });
    return true;
  }
  if (type === "ClassDeclaration" || type === "ClassExpression") {
    const scope = new Set<string>();
    if (type === "ClassExpression") {
      addIdName(node.id, scope);
    }
    withScope(scope, ctx, () => {
      walkNode(node.superClass, ctx);
      walkNode(node.body, ctx);
      scanTypeImports(node.implements, ctx);
      scanTypeImports(node.typeParameters, ctx);
    });
    return true;
  }
  return false;
};

const walkImportExport = (node: AstNode, type: string, ctx: WalkContext): boolean => {
  if (type === "ImportExpression") {
    ctx.violations.push("dynamic import() is forbidden");
    return true;
  }
  if (type === "MetaProperty") {
    ctx.violations.push("meta-property is forbidden");
    return true;
  }
  if (
    type === "ImportDeclaration" ||
    type === "ExportAllDeclaration" ||
    type === "ExportNamedDeclaration"
  ) {
    const spec = readSpecifier(node);
    if (spec !== undefined) {
      ctx.imports.push(spec);
    } else {
      walkNode(node.declaration, ctx);
      for (const item of nodesOf(node.specifiers)) {
        walkNode(item.local, ctx);
      }
    }
    return true;
  }
  return false;
};

const walkNode = (node: unknown, ctx: WalkContext, memberParent?: AstNode) => {
  if (Array.isArray(node)) {
    for (const item of node) {
      walkNode(item, ctx);
    }
    return;
  }
  if (!isObject(node)) {
    return;
  }
  const type = typeof node.type === "string" ? node.type : "";
  if (type.startsWith("TS")) {
    walkTsNode(node, type, ctx);
    return;
  }
  if (
    walkImportExport(node, type, ctx) ||
    walkScoped(node, type, ctx) ||
    walkSpecial(node, type, memberParent, ctx)
  ) {
    return;
  }
  for (const value of Object.values(node)) {
    walkNode(value, ctx);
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
    violations: [],
    scopes: [],
    wrappers: tsExpressionWrappers(),
  };
  walkNode(program, ctx);
  return { imports: ctx.imports, globals: ctx.globals, violations: ctx.violations };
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

const allowedGlobalsFor = (path: string, policy: BoundaryPolicy): ReadonlySet<string> => {
  const allowed = new Set(pureGlobals());
  if (policy.chromeAllowed.has(path)) {
    for (const name of chromeGlobals()) {
      allowed.add(name);
    }
  }
  if (policy.fetchAllowed.has(path)) {
    for (const name of fetchGlobals()) {
      allowed.add(name);
    }
  }
  if (policy.clockAllowed.has(path)) {
    for (const name of clockGlobals()) {
      allowed.add(name);
    }
  }
  return allowed;
};

const checkGlobals = (
  path: string,
  globals: ReadonlySet<string>,
  policy: BoundaryPolicy,
): string[] => {
  const allowed = allowedGlobalsFor(path, policy);
  return [...globals]
    .filter((name) => !allowed.has(name))
    .sort()
    .map((name) => `${path}: forbidden global "${name}"`);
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
  const syntaxProblems = facts.violations.map((reason) => `${path}: ${reason}`);
  return [...importProblems, ...syntaxProblems, ...checkGlobals(path, facts.globals, policy)];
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
