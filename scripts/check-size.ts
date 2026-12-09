import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { evaluateSizeBudgets, parseSizeBudgets } from "./size-budget.ts";

const BUDGET_FILE = ".size-limit.json";
const DIST_DIR = "dist";
const SITE_DIST_DIR = "dist-site";
const ZIP_FILE = "coupon-clipper.zip";

export const collectBundleSizes = (): Map<string, number> => {
  const sizes = new Map<string, number>();
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const posixPath = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(full, posixPath);
      } else {
        sizes.set(posixPath, statSync(full).size);
      }
    }
  };
  if (existsSync(DIST_DIR)) {
    walk(DIST_DIR, DIST_DIR);
  }
  if (existsSync(SITE_DIST_DIR)) {
    walk(SITE_DIST_DIR, SITE_DIST_DIR);
  }
  if (existsSync(ZIP_FILE)) {
    sizes.set(ZIP_FILE, statSync(ZIP_FILE).size);
  }
  return sizes;
};

if (process.argv[1]?.endsWith("check-size.ts") === true) {
  const raw: unknown = JSON.parse(readFileSync(BUDGET_FILE, "utf8"));
  const budgets = parseSizeBudgets(raw);
  if (budgets === undefined) {
    throw new Error(`${BUDGET_FILE} must be a non-empty array of { path, limit } byte budgets`);
  }
  const report = evaluateSizeBudgets(budgets, collectBundleSizes());
  for (const m of report.measurements) {
    process.stdout.write(
      `${m.ok ? "ok  " : "FAIL"} ${m.path}: ${String(m.bytes)} B / ${String(m.limitBytes)} B\n`,
    );
  }
  if (!report.ok) {
    process.stderr.write(report.problems.map((line) => `FAIL size: ${line}\n`).join(""));
    process.exitCode = 1;
  }
}
