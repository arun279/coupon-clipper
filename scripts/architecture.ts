import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseSync } from "oxc-parser";
import { isObject } from "../src/shape.ts";

export interface BoundaryPolicy {
  readonly deps: Readonly<Record<string, readonly string[]>>;
  readonly chromeAllowed: ReadonlySet<string>;
  readonly fetchAllowed: ReadonlySet<string>;
  readonly clockAllowed: ReadonlySet<string>;
  readonly domAllowed?: ReadonlySet<string>;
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
    "src/view.ts": ["src/state.ts"],
    "src/popup.ts": ["src/messages.ts", "src/shape.ts", "src/state.ts", "src/view.ts"],
    "src/popup-render.ts": ["src/shape.ts", "src/view.ts"],
    "src/background.ts": ["src/marks.ts", "src/messages.ts", "src/worker.ts"],
    "src/popup-page.ts": [
      "src/messages.ts",
      "src/popup-render.ts",
      "src/popup.ts",
      "src/shape.ts",
      "src/state.ts",
    ],
  },
  chromeAllowed: new Set(["src/background.ts", "src/popup-page.ts"]),
  fetchAllowed: new Set(["src/transport.ts"]),
  clockAllowed: new Set(["src/transport.ts", "src/background.ts", "src/popup-page.ts"]),
  domAllowed: new Set(["src/popup-page.ts"]),
});

const bareValueGlobals = (): ReadonlySet<string> => new Set(["Infinity", "NaN", "undefined"]);

const pureCallables = (): ReadonlySet<string> =>
  new Set(["Boolean", "Number", "String", "decodeURIComponent", "encodeURIComponent"]);

const pureConstructables = (): ReadonlySet<string> =>
  new Set(["Error", "Map", "Promise", "RegExp", "Set", "TextDecoder", "URL", "URLSearchParams"]);

const pureInstanceof = (): ReadonlySet<string> => new Set(["Error", "Map", "RegExp", "Set", "URL"]);

const pureMembers = (): ReadonlyMap<string, ReadonlySet<string>> =>
  new Map([
    ["Array", new Set(["isArray"])],
    ["Date", new Set(["parse"])],
    ["Intl", new Set(["DateTimeFormat", "NumberFormat"])],
    ["JSON", new Set(["parse", "stringify"])],
    ["Math", new Set(["abs", "ceil", "floor", "max", "min", "round", "trunc"])],
    [
      "Number",
      new Set(["NaN", "isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt"]),
    ],
    ["Object", new Set(["entries", "fromEntries", "hasOwn", "is", "keys", "values"])],
    ["Promise", new Set(["all", "allSettled", "race", "reject", "resolve", "withResolvers"])],
    ["URL", new Set(["parse"])],
  ]);

const tsExpressionWrappers = (): ReadonlySet<string> =>
  new Set([
    "TSSatisfiesExpression",
    "TSAsExpression",
    "TSTypeAssertion",
    "TSNonNullExpression",
    "TSInstantiationExpression",
  ]);

const namedDeclTypes = (): ReadonlySet<string> =>
  new Set(["FunctionDeclaration", "ClassDeclaration"]);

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

export interface GlobalUse {
  readonly name: string;
  readonly kind: "bare" | "call" | "new" | "instanceof" | "member";
  readonly member: string | null;
  readonly mutated: boolean;
}

export interface ModuleFacts {
  readonly imports: readonly string[];
  readonly globals: readonly GlobalUse[];
  readonly violations: readonly string[];
}

type AstNode = Record<string, unknown>;

type Usage =
  | { readonly kind: "call" }
  | { readonly kind: "new" }
  | { readonly kind: "instanceof" }
  | { readonly kind: "member"; readonly member: string | null; readonly mutated: boolean };

interface WalkContext {
  readonly imports: string[];
  readonly globals: GlobalUse[];
  readonly violations: string[];
  readonly scopes: ReadonlySet<string>[];
  readonly wrappers: ReadonlySet<string>;
  writing: boolean;
}

const nodesOf = (value: unknown): AstNode[] => (Array.isArray(value) ? value.filter(isObject) : []);

const isBound = (name: string, scopes: readonly ReadonlySet<string>[]): boolean =>
  scopes.some((scope) => scope.has(name));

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

const walkExcept = (node: AstNode, ctx: WalkContext, skip: readonly string[]) => {
  for (const [key, value] of Object.entries(node)) {
    if (!skip.includes(key)) {
      walkNode(value, ctx);
    }
  }
};

const forbiddenMemberNames = (): ReadonlySet<string> =>
  new Set([
    "constructor",
    "__proto__",
    "prototype",
    "__lookupGetter__",
    "__lookupSetter__",
    "__defineGetter__",
    "__defineSetter__",
  ]);

const keyNameOf = (node: unknown): string | undefined => {
  if (isObject(node) && typeof node.name === "string") {
    return node.name;
  }
  return isObject(node) && typeof node.value === "string" ? node.value : undefined;
};

const walkObjectPattern = (properties: readonly AstNode[], ctx: WalkContext) => {
  for (const prop of properties) {
    if (prop.type === "RestElement") {
      walkPattern(prop.argument, ctx);
    } else {
      if (prop.computed === true) {
        ctx.violations.push("computed destructuring key is forbidden");
        withWriting(ctx, false, () => walkNode(prop.key, ctx));
      } else {
        const keyName = keyNameOf(prop.key);
        if (keyName !== undefined && forbiddenMemberNames().has(keyName)) {
          ctx.violations.push(`${keyName} property access is forbidden`);
        }
      }
      walkPattern(prop.value, ctx);
    }
  }
};

const walkPattern = (node: unknown, ctx: WalkContext) => {
  if (!isObject(node)) {
    return;
  }
  walkNode(node.decorators, ctx);
  scanTypeImports(node.typeAnnotation, ctx);
  if (node.type === "RestElement") {
    walkPattern(node.argument, ctx);
  } else if (node.type === "AssignmentPattern") {
    walkPattern(node.left, ctx);
    withWriting(ctx, false, () => walkNode(node.right, ctx));
  } else if (node.type === "TSParameterProperty") {
    walkPattern(node.parameter, ctx);
  } else if (node.type === "ArrayPattern") {
    for (const element of nodesOf(node.elements)) {
      walkPattern(element, ctx);
    }
  } else if (node.type === "ObjectPattern") {
    walkObjectPattern(nodesOf(node.properties), ctx);
  } else if (ctx.writing) {
    walkNode(node, ctx);
  }
};

const withScope = (bindings: ReadonlySet<string>, ctx: WalkContext, fn: () => void) => {
  ctx.scopes.push(bindings);
  fn();
  ctx.scopes.pop();
};

const withWriting = (ctx: WalkContext, writing: boolean, fn: () => void) => {
  const prev = ctx.writing;
  ctx.writing = writing;
  fn();
  ctx.writing = prev;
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
  withScope(scope, ctx, () => {
    for (const param of params) {
      walkPattern(param, ctx);
    }
    walkExcept(node, ctx, ["id", "params"]);
  });
};

const walkScopedLoop = (node: AstNode, ctx: WalkContext) => {
  const scope = new Set<string>();
  collectDeclBindings(node.type === "ForStatement" ? node.init : node.left, scope);
  withScope(scope, ctx, () => {
    if (isObject(node.left) && node.left.type !== "VariableDeclaration") {
      withWriting(ctx, true, () => walkPattern(node.left, ctx));
      walkExcept(node, ctx, ["left"]);
    } else {
      walkExcept(node, ctx, []);
    }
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

const isMutatingMember = (usage: Usage | undefined): boolean =>
  usage?.kind === "member" && usage.mutated;

const walkMember = (node: AstNode, usage: Usage | undefined, ctx: WalkContext) => {
  const mutated = ctx.writing || isMutatingMember(usage);
  if (node.computed === true) {
    ctx.violations.push("computed property access is forbidden");
  }
  const member =
    node.computed === false && isObject(node.property) && typeof node.property.name === "string"
      ? node.property.name
      : null;
  if (member !== null && forbiddenMemberNames().has(member)) {
    ctx.violations.push(`${member} property access is forbidden`);
  }
  withWriting(ctx, false, () => {
    walkNode(node.object, ctx, { kind: "member", member, mutated });
    if (node.computed === true) {
      walkNode(node.property, ctx);
    }
  });
};

const walkKeyedMember = (node: AstNode, ctx: WalkContext) => {
  if (node.computed !== true && keyNameOf(node.key) === "__proto__") {
    ctx.violations.push("__proto__ property definition is forbidden");
  }
  walkExcept(node, ctx, node.computed === true ? [] : ["key"]);
};

const walkTsNode = (node: AstNode, type: string, usage: Usage | undefined, ctx: WalkContext) => {
  if (type === "TSImportEqualsDeclaration") {
    ctx.violations.push("import = require() is forbidden");
  } else if (type === "TSExportAssignment") {
    ctx.violations.push("export = is forbidden");
  } else if (type === "TSModuleDeclaration") {
    ctx.violations.push("namespace/module declaration is forbidden");
  } else if (type === "TSEnumDeclaration") {
    ctx.violations.push("enum declaration is forbidden");
  } else if (
    type === "TSAbstractPropertyDefinition" ||
    type === "TSAbstractMethodDefinition" ||
    type === "TSAbstractAccessorProperty"
  ) {
    walkKeyedMember(node, ctx);
  } else if (ctx.wrappers.has(type)) {
    withWriting(ctx, ctx.writing || isMutatingMember(usage), () => walkNode(node.expression, ctx));
    walkExcept(node, ctx, ["expression"]);
  } else {
    scanTypeImports(node, ctx);
  }
};

const walkUsageNode = (node: AstNode, type: string, ctx: WalkContext): boolean => {
  if (type === "CallExpression" || type === "NewExpression") {
    walkNode(node.callee, ctx, { kind: type === "CallExpression" ? "call" : "new" });
    walkExcept(node, ctx, ["callee"]);
    return true;
  }
  if (type === "BinaryExpression" && node.operator === "instanceof") {
    walkNode(node.left, ctx);
    walkNode(node.right, ctx, { kind: "instanceof" });
    return true;
  }
  if (type === "AssignmentExpression") {
    withWriting(ctx, true, () => walkPattern(node.left, ctx));
    walkNode(node.right, ctx);
    return true;
  }
  if (type === "UpdateExpression" || (type === "UnaryExpression" && node.operator === "delete")) {
    withWriting(ctx, true, () => walkNode(node.argument, ctx));
    return true;
  }
  return false;
};

const isForbiddenProtoLiteral = (node: AstNode, type: string): boolean =>
  (type === "Literal" &&
    typeof node.value === "string" &&
    forbiddenMemberNames().has(node.value)) ||
  (type === "TemplateElement" &&
    isObject(node.value) &&
    typeof node.value.cooked === "string" &&
    forbiddenMemberNames().has(node.value.cooked));

const recordIdentifier = (node: AstNode, usage: Usage | undefined, ctx: WalkContext) => {
  if (typeof node.name === "string" && !isBound(node.name, ctx.scopes)) {
    ctx.globals.push({
      name: node.name,
      kind: usage?.kind ?? "bare",
      member: usage?.kind === "member" ? usage.member : null,
      mutated: usage?.kind === "member" ? usage.mutated : ctx.writing,
    });
  }
  walkExcept(node, ctx, ["name"]);
};

const walkSpecial = (
  node: AstNode,
  type: string,
  usage: Usage | undefined,
  ctx: WalkContext,
): boolean => {
  if (type === "Decorator") {
    ctx.violations.push("decorator is forbidden");
    return true;
  }
  if (isForbiddenProtoLiteral(node, type)) {
    ctx.violations.push("constructor/prototype literal is forbidden");
    return true;
  }
  if (type === "ParenthesizedExpression" || type === "ChainExpression") {
    withWriting(ctx, ctx.writing || isMutatingMember(usage), () => walkNode(node.expression, ctx));
    return true;
  }
  if (type === "Identifier") {
    recordIdentifier(node, usage, ctx);
    return true;
  }
  if (type === "MemberExpression") {
    walkMember(node, usage, ctx);
    return true;
  }
  if (type === "VariableDeclarator") {
    walkPattern(node.id, ctx);
    walkExcept(node, ctx, ["id"]);
    return true;
  }
  if (
    type === "Property" ||
    type === "PropertyDefinition" ||
    type === "MethodDefinition" ||
    type === "AccessorProperty"
  ) {
    walkKeyedMember(node, ctx);
    return true;
  }
  if (type === "LabeledStatement") {
    walkExcept(node, ctx, ["label"]);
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
      walkExcept(node, ctx, ["param"]);
    });
    return true;
  }
  if (type === "ClassDeclaration" || type === "ClassExpression") {
    const scope = new Set<string>();
    if (type === "ClassExpression") {
      addIdName(node.id, scope);
    }
    withScope(scope, ctx, () => {
      walkExcept(node, ctx, ["id"]);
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

const walkNode = (node: unknown, ctx: WalkContext, usage?: Usage) => {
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
    walkTsNode(node, type, usage, ctx);
    return;
  }
  if (
    walkImportExport(node, type, ctx) ||
    walkScoped(node, type, ctx) ||
    walkUsageNode(node, type, ctx) ||
    walkSpecial(node, type, usage, ctx)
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
    globals: [],
    violations: [],
    scopes: [],
    wrappers: tsExpressionWrappers(),
    writing: false,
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

const domInstanceof = (): ReadonlySet<string> =>
  new Set(["Element", "HTMLElement", "HTMLTemplateElement", "Node"]);

const isAllowedChromeMember = (name: string, member: string): boolean =>
  name === "chrome" ||
  (name === "navigator" && member === "onLine") ||
  (name === "performance" && member === "now") ||
  (name === "crypto" && member === "randomUUID");

const isAllowedDomMember = (name: string, member: string): boolean =>
  (name === "document" && (member === "getElementById" || member === "activeElement")) ||
  (name === "window" && member === "addEventListener");

const isAllowedMemberUse = (use: GlobalUse, path: string, policy: BoundaryPolicy): boolean => {
  if (use.member === null) {
    return false;
  }
  if (policy.chromeAllowed.has(path) && isAllowedChromeMember(use.name, use.member)) {
    return true;
  }
  if (policy.domAllowed?.has(path) === true && isAllowedDomMember(use.name, use.member)) {
    return true;
  }
  if (use.name === "Date" && use.member === "now" && policy.clockAllowed.has(path)) {
    return true;
  }
  if (
    policy.fetchAllowed.has(path) &&
    ((use.name === "AbortSignal" && use.member === "timeout") ||
      (use.name === "location" && (use.member === "href" || use.member === "origin")))
  ) {
    return true;
  }
  return pureMembers().get(use.name)?.has(use.member) === true;
};

const isAllowedCallUse = (name: string, path: string, policy: BoundaryPolicy): boolean =>
  pureCallables().has(name) ||
  (policy.fetchAllowed.has(path) && name === "fetch") ||
  (policy.clockAllowed.has(path) && (name === "setTimeout" || name === "clearTimeout"));

const isAllowedGlobalUse = (use: GlobalUse, path: string, policy: BoundaryPolicy): boolean => {
  if (use.mutated) {
    return false;
  }
  if (use.kind === "bare") {
    return bareValueGlobals().has(use.name);
  }
  if (use.kind === "call") {
    return isAllowedCallUse(use.name, path, policy);
  }
  if (use.kind === "new") {
    return (
      pureConstructables().has(use.name) || (policy.clockAllowed.has(path) && use.name === "Date")
    );
  }
  if (use.kind === "instanceof") {
    return (
      pureInstanceof().has(use.name) ||
      (policy.fetchAllowed.has(path) && use.name === "DOMException") ||
      (policy.domAllowed?.has(path) === true && domInstanceof().has(use.name))
    );
  }
  return isAllowedMemberUse(use, path, policy);
};

const describeGlobalUse = (use: GlobalUse): string =>
  use.member !== null ? `${use.name}.${use.member}` : use.name;

const checkGlobals = (
  path: string,
  globals: readonly GlobalUse[],
  policy: BoundaryPolicy,
): string[] => {
  const bad = new Set<string>();
  for (const use of globals) {
    if (!isAllowedGlobalUse(use, path, policy)) {
      bad.add(
        use.mutated
          ? `${path}: mutating global "${describeGlobalUse(use)}" is forbidden`
          : `${path}: forbidden global "${describeGlobalUse(use)}"`,
      );
    }
  }
  return [...bad].sort();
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
