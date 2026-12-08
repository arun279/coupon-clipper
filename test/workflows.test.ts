import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MODEL_GROUPS } from "../scripts/tlc-verdict.ts";
import { at, isObject } from "../src/shape.ts";

const workflowFiles = readdirSync(".github/workflows").map((name) => `.github/workflows/${name}`);
const files = [...workflowFiles, ".github/actions/setup/action.yml"];

interface JobEntry {
  readonly id: string;
  readonly job: unknown;
  readonly needed: readonly string[];
}

interface AllowedGateJob {
  readonly condition: string;
  readonly needs: readonly string[];
  readonly extraEnv: ReadonlyArray<readonly [string, string]>;
}

const expr = (body: string) => `\${{ ${body} }}`;

const ALLOWED_GATE_JOBS = new Map<string, AllowedGateJob>([
  [
    ".github/workflows/checks.yml:model",
    {
      condition: expr("always()"),
      needs: ["model-shard"],
      extraEnv: [],
    },
  ],
  [
    ".github/workflows/checks.yml:scorecard",
    {
      condition: expr("!cancelled() && github.event_name == 'pull_request'"),
      needs: ["gates", "mutation", "security", "model"],
      extraEnv: [["SCORECARD", expr("steps.render.outputs.status")]],
    },
  ],
]);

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

const jobsIn = (path: string): JobEntry[] => {
  const document: unknown = parse(readFileSync(path, "utf8"));
  const jobs = at(document, "jobs");
  if (!isObject(jobs)) {
    return [];
  }
  return Object.entries(jobs).map(([name, job]) => ({
    id: `${path}:${name}`,
    job,
    needed: neededJobsOf(job),
  }));
};

const isStrictVerifyStep = (step: unknown, spec: AllowedGateJob): boolean => {
  if (!isObject(step)) {
    return false;
  }
  const keys = Object.keys(step).sort();
  if (keys.length !== 2 || keys[0] !== "env" || keys[1] !== "run") {
    return false;
  }
  const env = at(step, "env");
  const run = at(step, "run");
  if (!isObject(env) || typeof run !== "string") {
    return false;
  }
  const neededVars = spec.needs.map((dep) => {
    const target = `\${{ needs.${dep}.result }}`;
    const match = Object.entries(env).find(([, value]) => value === target);
    return match?.[0];
  });
  if (neededVars.some((name) => name === undefined)) {
    return false;
  }
  for (const [key, expected] of spec.extraEnv) {
    if (env[key] !== expected) {
      return false;
    }
  }
  const bound = [
    ...neededVars.filter((name): name is string => name !== undefined),
    ...spec.extraEnv.map(([key]) => key),
  ];
  if (Object.keys(env).length !== bound.length) {
    return false;
  }
  if (bound.length === 1 && run.trim() === `test "$${bound[0]}" = success`) {
    return true;
  }
  const expectedArgs = bound.map((name) => `"$${name}"`).join(" ");
  return run.trim() === `scripts/check-job-results.sh ${expectedArgs}`;
};

describe("workflow steps", () => {
  it("run one command each, so every longer script lives in a checked shell file", () => {
    const runs = files.flatMap(runsIn);
    expect(runs.length).toBeGreaterThan(0);
    const shellOf = (run: string) => run.trim().replaceAll(/\$\{\{.*?\}\}/g, "");
    expect(runs.filter((run) => /[\n;|&]/.test(shellOf(run)))).toEqual([]);
  });

  it("forbids continue-on-error or defaults on jobs and pins every needs-gated job strictly", () => {
    for (const path of workflowFiles) {
      expect(at(parse(readFileSync(path, "utf8")), "defaults")).toBeUndefined();
    }
    const allJobs = workflowFiles.flatMap(jobsIn);
    for (const { job } of allJobs) {
      expect(at(job, "continue-on-error")).toBeUndefined();
      expect(at(job, "defaults")).toBeUndefined();
    }
    const gated = allJobs.filter(({ needed }) => needed.length > 0);
    expect(gated.map(({ id }) => id).sort()).toEqual([...ALLOWED_GATE_JOBS.keys()].sort());
    for (const { id, job, needed } of gated) {
      const spec = ALLOWED_GATE_JOBS.get(id);
      expect(spec).toBeDefined();
      if (spec === undefined) {
        continue;
      }
      expect(at(job, "if")).toBe(spec.condition);
      expect(needed).toEqual(spec.needs);
      const steps = at(job, "steps");
      expect(Array.isArray(steps) && steps.some((step) => isStrictVerifyStep(step, spec))).toBe(
        true,
      );
    }
  });

  it("keeps the model-shard matrix in sync with MODEL_GROUPS", () => {
    const checks: unknown = parse(readFileSync(".github/workflows/checks.yml", "utf8"));
    const matrixGroups = at(checks, "jobs", "model-shard", "strategy", "matrix", "group");
    expect(matrixGroups).toEqual([...MODEL_GROUPS]);
  });
});
