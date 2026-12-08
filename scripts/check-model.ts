import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { isObject } from "../src/shape.ts";
import { meets, propertiesOf, verdictOf } from "./tlc-verdict.ts";

const expectations: unknown = JSON.parse(readFileSync("model/expectations.json", "utf8"));
if (!isObject(expectations)) {
  throw new Error("model/expectations.json is not an object");
}

const jar = (process.env.PATH ?? "")
  .split(delimiter)
  .map((directory) => resolve(directory, "tla2tools"))
  .find((path) => existsSync(path));
if (jar === undefined) {
  throw new Error("tla2tools is not on PATH; install it from .github/actions/setup/tools.json");
}

const skipped = new Set(process.argv.slice(2));

const check = (config: string, expected: unknown) => {
  const scratch = mkdtempSync(join(tmpdir(), "tlc-"));
  copyFileSync("model/Clipper.tla", join(scratch, "Clipper.tla"));
  copyFileSync(`model/${config}.cfg`, join(scratch, `${config}.cfg`));
  const started = Date.now();
  const { stdout, stderr } = spawnSync(
    "java",
    [
      "-Xmx2g",
      "-XX:+UseParallelGC",
      "-cp",
      jar,
      "tlc2.TLC",
      "-deadlock",
      "-workers",
      "2",
      "-metadir",
      join(scratch, "states"),
      "-config",
      `${config}.cfg`,
      "Clipper.tla",
    ],
    { cwd: scratch, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  rmSync(scratch, { recursive: true, force: true });
  const verdict = verdictOf(stdout, propertiesOf(readFileSync(`model/${config}.cfg`, "utf8")));
  const ok = typeof expected === "string" && meets(expected, verdict);
  const seconds = Math.round((Date.now() - started) / 1000);
  process.stdout.write(
    `${ok ? "ok  " : "FAIL"} ${config}: expected ${String(expected)}, got ${verdict.join(" + ") || "no verdict"} (${String(seconds)} s)\n`,
  );
  if (!ok) {
    process.stdout.write(`${stdout.slice(-4000)}${stderr}\n`);
  }
  return ok;
};

const results = Object.entries(expectations)
  .filter(([config]) => !skipped.has(config))
  .map(([config, expected]) => check(config, expected));

process.exitCode = results.every(Boolean) ? 0 : 1;
