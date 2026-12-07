import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import manifest from "../package.json" with { type: "json" };

const gate = manifest.scripts.maintainability;

const tangled = Array.from(
  { length: 200 },
  (_, i) =>
    `export const f${String(i)} = (a: number, b: number) => (a > ${String(i)} ? (b < a ? a * b : a - b) : a % 2 === 0 ? b ** 2 : a + b);`,
).join("\n");

const passes = (source: string) => {
  const folder = mkdtempSync(join(tmpdir(), "maintainability-"));
  onTestFinished(() => {
    rmSync(folder, { recursive: true });
  });
  mkdirSync(join(folder, "src"));
  writeFileSync(join(folder, "src", "probe.ts"), source);
  return spawnSync(gate, { shell: true, cwd: folder }).status === 0;
};

describe("the maintainability gate, run with the repo's own settings", () => {
  it("fails on a source file far past any reasonable limit", () => {
    expect(passes(tangled)).toBe(false);
  });

  it("passes a plain source file", () => {
    expect(passes("export const one = 1;\n")).toBe(true);
  });

  it("scores every source file", () => {
    const sources = readdirSync("src", { recursive: true, encoding: "utf8" });
    const scored: unknown = JSON.parse(
      spawnSync(`${gate} --json`, { shell: true, encoding: "utf8" }).stdout,
    );
    expect(scored).toHaveLength(sources.filter((name) => name.endsWith(".ts")).length);
  });
});
