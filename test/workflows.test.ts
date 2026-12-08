import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MODEL_GROUPS } from "../scripts/tlc-verdict.ts";
import { at, isObject } from "../src/shape.ts";

const workflowFiles = readdirSync(".github/workflows").map((name) => `.github/workflows/${name}`);
const files = [...workflowFiles, ".github/actions/setup/action.yml"];

const runsIn = (path: string): string[] => {
  const document: unknown = parse(readFileSync(path, "utf8"));
  const jobs = at(document, "jobs");
  const stepLists = [
    at(document, "runs", "steps"),
    ...Object.values(isObject(jobs) ? jobs : {}).map((job) => at(job, "steps")),
  ];
  return stepLists
    .flatMap((steps): unknown[] => (Array.isArray(steps) ? steps : []))
    .flatMap((step) => {
      const run = at(step, "run");
      return typeof run === "string" ? [run] : [];
    });
};

const neededJobsOf = (job: unknown): string[] => {
  const needs = at(job, "needs");
  if (typeof needs === "string") {
    return [needs];
  }
  return Array.isArray(needs)
    ? needs.filter((item): item is string => typeof item === "string")
    : [];
};

const gatedJobsIn = (path: string): Array<{ id: string; job: unknown; needed: string[] }> => {
  const document: unknown = parse(readFileSync(path, "utf8"));
  const jobs = at(document, "jobs");
  if (!isObject(jobs)) {
    return [];
  }
  return Object.entries(jobs)
    .map(([name, job]) => ({ id: `${path}:${name}`, job, needed: neededJobsOf(job) }))
    .filter(({ needed }) => needed.length > 0);
};

describe("workflow steps", () => {
  it("run one command each, so every longer script lives in a checked shell file", () => {
    const runs = files.flatMap(runsIn);
    expect(runs.length).toBeGreaterThan(0);
    const shellOf = (run: string) => run.trim().replaceAll(/\$\{\{.*?\}\}/g, "");
    expect(runs.filter((run) => /[\n;|&]/.test(shellOf(run)))).toEqual([]);
  });

  it("requires every job with needs to use always() and verify each needed job result", () => {
    const gated = workflowFiles.flatMap(gatedJobsIn);
    for (const { job, needed } of gated) {
      const condition = at(job, "if");
      expect(typeof condition === "string" && /\balways\(\)/.test(condition)).toBe(true);
      const serialized = JSON.stringify(at(job, "steps"));
      for (const dep of needed) {
        expect(serialized).toContain(`needs.${dep}.result`);
      }
      expect(serialized).toContain("success");
    }
    expect(gated.map(({ id }) => id)).toContain(".github/workflows/checks.yml:model");
  });

  it("keeps the model-shard matrix in sync with MODEL_GROUPS", () => {
    const checks: unknown = parse(readFileSync(".github/workflows/checks.yml", "utf8"));
    const matrixGroups = at(checks, "jobs", "model-shard", "strategy", "matrix", "group");
    expect(matrixGroups).toEqual([...MODEL_GROUPS]);
  });
});
