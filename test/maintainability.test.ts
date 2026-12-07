import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { at } from "../src/shape.ts";

const tangled = Array.from(
  { length: 200 },
  (_, i) =>
    `export const f${String(i)} = (a: number, b: number) => (a > ${String(i)} ? (b < a ? a * b : a - b) : a % 2 === 0 ? b ** 2 : a + b);`,
).join("\n");

const folders: string[] = [];

const passes = (source: string) => {
  const command = at(
    JSON.parse(readFileSync("package.json", "utf8")),
    "scripts",
    "maintainability",
  );
  if (typeof command !== "string" || !command.startsWith("fta src ")) {
    throw new Error("the maintainability script no longer starts with `fta src`");
  }
  const folder = mkdtempSync(join(tmpdir(), "maintainability-"));
  folders.push(folder);
  writeFileSync(join(folder, "probe.ts"), source);
  return spawnSync(command.replace("fta src ", `fta ${folder} `), { shell: true }).status === 0;
};

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true });
  }
});

describe("the maintainability gate, run with the repo's own settings", () => {
  it("fails on a source file far past any reasonable limit", () => {
    expect(passes(tangled)).toBe(false);
  });

  it("passes a plain source file", () => {
    expect(passes("export const one = 1;\n")).toBe(true);
  });
});
