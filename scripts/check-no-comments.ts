import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { TokenType, tokenize } from "@csstools/css-tokenizer";
import { parseSync } from "oxc-parser";
import { type DefaultTreeAdapterTypes, parse as parseHtml } from "parse5";
import { CST, Lexer } from "yaml";
import { cfgComments, tlaComments } from "./tla-comments.ts";

type CountComments = (source: string, path: string) => number;

const scriptComments: CountComments = (source, path) => {
  const { comments, errors } = parseSync(path, source);
  if (errors.length > 0) {
    throw new Error(errors.map((error) => error.message).join("; "));
  }
  return comments.length;
};

const yamlComments: CountComments = (source) =>
  [...new Lexer().lex(source)].filter((token) => CST.tokenType(token) === "comment").length;

const cssComments: CountComments = (source) =>
  tokenize({ css: source }).filter((token) => token[0] === TokenType.Comment).length;

const embeddedCounters: Record<string, CountComments> = {
  script: (source) => scriptComments(source, "inline.js"),
  style: cssComments,
};

const htmlComments = (node: DefaultTreeAdapterTypes.Node): number => {
  const children = "childNodes" in node ? node.childNodes : [];
  const templateContent = "content" in node ? [node.content] : [];
  const text = children.map((child) => ("value" in child ? child.value : "")).join("");
  const own = node.nodeName === "#comment" ? 1 : 0;
  const embedded = embeddedCounters[node.nodeName]?.(text, "") ?? 0;
  const attributes = ("attrs" in node ? node.attrs : []).reduce(
    (sum, { name, value }) =>
      sum +
      (name === "style" ? cssComments(value, "") : 0) +
      (name.startsWith("on") ? scriptComments(value, "inline.js") : 0),
    0,
  );
  return [...children, ...templateContent].reduce(
    (sum, child) => sum + htmlComments(child),
    own + embedded + attributes,
  );
};

const shellComments = (node: unknown): number => {
  if (typeof node !== "object" || node === null) {
    return 0;
  }
  return Object.values(node).reduce(
    (sum: number, child: unknown) => sum + shellComments(child),
    "Hash" in node && "Text" in node ? 1 : 0,
  );
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TEXT_CHUNKS = new Set(["tEXt", "iTXt", "zTXt", "eXIf"]);

const pngComments: CountComments = (_source, path) => {
  const bytes = readFileSync(path);
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error("not a PNG file");
  }
  let found = 0;
  for (let at = PNG_SIGNATURE.length; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    found += PNG_TEXT_CHUNKS.has(bytes.toString("latin1", at + 4, at + 8)) ? 1 : 0;
  }
  return found;
};

const counters: Record<string, CountComments> = {
  ".ts": scriptComments,
  ".js": scriptComments,
  ".mjs": scriptComments,
  ".cjs": scriptComments,
  ".json": (source) => {
    JSON.parse(source);
    return 0;
  },
  ".yml": yamlComments,
  ".yaml": yamlComments,
  ".css": cssComments,
  ".html": (source) => htmlComments(parseHtml(source)),
  ".sh": (source) => {
    const withoutShebang = source.replace(/^#!.*/, "");
    const tree: unknown = JSON.parse(
      execFileSync("shfmt", ["--to-json"], { input: withoutShebang }).toString(),
    );
    return shellComments(tree);
  },
  ".tla": tlaComments,
  ".cfg": cfgComments,
  ".png": pngComments,
  ".gitignore": (source) => source.split("\n").filter((line) => line.startsWith("#")).length,
};

const markdown = new Set([".md", ".mdx", ".markdown"]);

const problemIn = (path: string): string | undefined => {
  const type = extname(path) || basename(path);
  if (markdown.has(type)) {
    return "Markdown files are not allowed; project documentation lives outside the repository";
  }
  const count = counters[type];
  if (count === undefined) {
    return `no comment check exists for "${type}" files; add one to scripts/check-no-comments.ts`;
  }
  try {
    const found = count(readFileSync(path, "utf8"), path);
    return found > 0 ? `${String(found)} comment(s)` : undefined;
  } catch (error) {
    return `could not be parsed (${error instanceof Error ? error.message : String(error)})`;
  }
};

const problems = execFileSync("git", ["ls-files", "-z"])
  .toString()
  .split("\0")
  .filter((path) => path !== "")
  .flatMap((path) => {
    const problem = problemIn(path);
    return problem === undefined ? [] : [`${path}: ${problem}\n`];
  });

if (problems.length > 0) {
  process.stderr.write(
    [
      "Comments are not allowed in any file, including tool directives such as biome-ignore,\n",
      "oxlint-disable, @ts-expect-error or cspell:ignore. Fix the code, or configure the tool\n",
      "in its config file. The only exception is a shebang on the first line of a shell script.\n",
      ...problems,
    ].join(""),
  );
  process.exitCode = 1;
}
