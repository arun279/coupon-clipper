import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { at } from "../src/shape.ts";

export const MODEL = import.meta.dirname;

const tools: unknown = JSON.parse(
  readFileSync(join(MODEL, "../.github/actions/setup/tools.json"), "utf8"),
);
const sha256 = at(tools, "tla2tools", "sha256");
if (typeof sha256 !== "string") {
  throw new Error("tools.json has no tla2tools sha256");
}
const jar = join(homedir(), ".cache/ci-tools", sha256);
const got = createHash("sha256").update(readFileSync(jar)).digest("hex");
if (got !== sha256) {
  throw new Error(`${jar} has sha256 ${got}, expected ${sha256}`);
}

export const tlc = (
  config: string,
  options: readonly string[] = [],
  workers = process.env.TLC_WORKERS ?? "2",
) => {
  const meta = mkdtempSync(join(tmpdir(), "tlc-"));
  const { stdout, stderr } = spawnSync(
    process.env.JAVA ?? "java",
    [
      "-Xmx2g",
      "-XX:+UseParallelGC",
      "-cp",
      jar,
      "tlc2.TLC",
      "-deadlock",
      "-workers",
      workers,
      "-noGenerateSpecTE",
      "-metadir",
      meta,
      "-config",
      config,
      ...options,
      join(MODEL, "Clipper.tla"),
    ],
    { encoding: "utf8", maxBuffer: 1 << 30 },
  );
  rmSync(meta, { recursive: true, force: true });
  return `${stdout}${stderr}`;
};
