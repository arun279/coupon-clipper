import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { at } from "../src/shape.ts";

const files = [
  ...readdirSync(".github/workflows").map((name) => `.github/workflows/${name}`),
  ".github/actions/setup/action.yml",
];

const runsIn = (path: string): string[] => {
  const document: unknown = parse(readFileSync(path, "utf8"));
  const jobs = at(document, "jobs");
  const stepLists = [
    at(document, "runs", "steps"),
    ...Object.values(typeof jobs === "object" && jobs !== null ? jobs : {}).map((job) =>
      at(job, "steps"),
    ),
  ];
  return stepLists
    .flatMap((steps): unknown[] => (Array.isArray(steps) ? steps : []))
    .flatMap((step) => {
      const run = at(step, "run");
      return typeof run === "string" ? [run] : [];
    });
};

describe("workflow steps", () => {
  it("run one command each, so every longer script lives in a checked shell file", () => {
    const runs = files.flatMap(runsIn);
    expect(runs.length).toBeGreaterThan(0);
    const shellOf = (run: string) => run.trim().replaceAll(/\$\{\{.*?\}\}/g, "");
    expect(runs.filter((run) => /[\n;|&]/.test(shellOf(run)))).toEqual([]);
  });
});
