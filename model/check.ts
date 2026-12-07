import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL, tlc } from "./tlc.ts";

const expectations: unknown = JSON.parse(readFileSync(join(MODEL, "expectations.json"), "utf8"));
if (typeof expectations !== "object" || expectations === null) {
  throw new Error("expectations.json is not an object");
}
const configs = readdirSync(MODEL)
  .filter((file) => file.endsWith(".cfg") && file !== "Simulate.cfg")
  .map((file) => file.slice(0, -".cfg".length));
const unlisted = configs.filter((name) => !(name in expectations));
const missing = Object.keys(expectations).filter((name) => !configs.includes(name));
if (unlisted.length > 0 || missing.length > 0) {
  throw new Error(
    `configs without an expectation: ${unlisted.join(" ")}; expectations without a config: ${missing.join(" ")}`,
  );
}
const only = process.argv.slice(2);
const chosen = Object.entries(expectations).filter(
  ([name]) =>
    only.length === 0 || only.some((pick) => name === pick || name.startsWith(`${pick}_`)),
);

const verdictOf = (out: string) => {
  if (out.includes("No error has been found")) {
    return "pass";
  }
  const violated =
    /Invariant (\w+) is violated/.exec(out)?.[1] ??
    /Action property (\w+) is violated/.exec(out)?.[1] ??
    /Temporal propert(?:y|ies) (.+?) (?:is|was|were) violated/
      .exec(out)?.[1]
      ?.split(/, and |, | and /)
      .join("+");
  return violated ?? (out.includes("Error") ? "error" : "incomplete");
};

const statesOf = (out: string) =>
  [...out.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] ?? "-";

const failures = chosen.filter(([name, want]) => {
  const started = Date.now();
  const out = tlc(join(MODEL, `${name}.cfg`));
  const got = verdictOf(out);
  const ok = want === "pass" ? got === "pass" : got.split("+").includes(String(want));
  const seconds = Math.round((Date.now() - started) / 1000);
  process.stdout.write(
    `| ${name} | ${String(want)} | ${got} | ${statesOf(out)} | ${String(seconds)}s | ${ok ? "ok" : "MISMATCH"} |\n`,
  );
  return !ok;
});

process.stdout.write(
  `${String(chosen.length - failures.length)} of ${String(chosen.length)} verdicts match\n`,
);
process.exitCode = failures.length === 0 && chosen.length > 0 ? 0 : 1;
