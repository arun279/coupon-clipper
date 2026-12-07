import { readdirSync, readFileSync } from "node:fs";
import { at } from "../src/shape.ts";

const budgets: unknown = JSON.parse(readFileSync(".size-limit.json", "utf8"));
const budgeted = new Set(
  (Array.isArray(budgets) ? budgets : []).map((entry: unknown) => String(at(entry, "path"))),
);
const shipped = readdirSync("dist", { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => `${entry.parentPath}/${entry.name}`);

const problems = [
  ...shipped.filter((path) => !budgeted.has(path)).map((path) => `${path} has no size budget`),
  ...[...budgeted].filter((path) => !shipped.includes(path)).map((path) => `${path} is not built`),
];
if (problems.length > 0) {
  process.stderr.write(`${problems.join("\n")}\nAdd or remove the entry in .size-limit.json.\n`);
  process.exitCode = 1;
}
