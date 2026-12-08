import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MODEL_GROUPS } from "../scripts/tlc-verdict.ts";
import { at, isObject } from "../src/shape.ts";

const workflowFiles = readdirSync(".github/workflows").map((name) => `.github/workflows/${name}`);
const files = [...workflowFiles, ".github/actions/setup/action.yml"];
const expr = (body: string) => `\${{ ${body} }}`;

const ALLOWED_WORKFLOW_KEYS = new Set(["name", "on", "permissions", "concurrency", "jobs"]);
const ALLOWED_JOB_KEYS = new Set([
  "runs-on",
  "timeout-minutes",
  "permissions",
  "steps",
  "outputs",
  "strategy",
  "needs",
  "if",
]);
const ALLOWED_WORKFLOW_STEP_KEYS = new Set(["uses", "with", "run", "env", "id", "if"]);
const ALLOWED_ACTION_STEP_KEYS = new Set([...ALLOWED_WORKFLOW_STEP_KEYS, "shell"]);
const FORBIDDEN_ENV_KEYS = new Set(["BASH_ENV", "ENV", "PATH"]);

const ALLOWED_STEP_IFS = new Map<string, string>([
  ["gates:metrics", expr("!cancelled()")],
  ["gates:pnpm fuzz", "github.event_name == 'push'"],
  ["mutation:metrics", expr("!cancelled()")],
  [
    'scorecard:scripts/post-scorecard.sh "$REPO" "$PR" "$RUNNER_TEMP/scorecard.md"',
    "github.event.pull_request.head.repo.full_name == github.repository",
  ],
]);

const EXPECTED_MODEL_JOB = {
  "runs-on": "ubuntu-24.04",
  "timeout-minutes": 2,
  needs: ["model-shard"],
  if: expr("always()"),
  permissions: { contents: "read" },
  steps: [
    {
      env: { RESULT: expr("needs.model-shard.result") },
      run: 'test "$RESULT" = success',
    },
  ],
};

const EXPECTED_SCORECARD_JOB = {
  "runs-on": "ubuntu-24.04",
  "timeout-minutes": 5,
  needs: ["gates", "mutation", "security", "model"],
  if: expr("!cancelled() && github.event_name == 'pull_request'"),
  permissions: { contents: "read", "pull-requests": "write" },
  steps: [
    {
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      with: { "persist-credentials": false },
    },
    {
      uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
      with: { "node-version-file": "package.json", "package-manager-cache": false },
    },
    {
      id: "render",
      env: {
        HEAD_SHA: expr("github.event.pull_request.head.sha"),
        GATES_RESULT: expr("needs.gates.result"),
        MUTATION_RESULT: expr("needs.mutation.result"),
        SECURITY_RESULT: expr("needs.security.result"),
        MODEL_RESULT: expr("needs.model.result"),
        COVERAGE_JSON: expr("needs.gates.outputs.coverage"),
        MUTATION_JSON: expr("needs.mutation.outputs.mutation"),
        OUTPUT_FILE: `${expr("runner.temp")}/scorecard.md`,
      },
      run: "node scripts/render-scorecard.ts",
    },
    {
      if: "github.event.pull_request.head.repo.full_name == github.repository",
      env: {
        GH_TOKEN: expr("github.token"),
        REPO: expr("github.repository"),
        PR: expr("github.event.pull_request.number"),
      },
      run: 'scripts/post-scorecard.sh "$REPO" "$PR" "$RUNNER_TEMP/scorecard.md"',
    },
    {
      env: {
        GATES: expr("needs.gates.result"),
        MUTATION: expr("needs.mutation.result"),
        SECURITY: expr("needs.security.result"),
        MODEL: expr("needs.model.result"),
        SCORECARD: expr("steps.render.outputs.status"),
      },
      run: 'scripts/check-job-results.sh "$GATES" "$MUTATION" "$SECURITY" "$MODEL" "$SCORECARD"',
    },
  ],
};

const stepsOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isObject) : [];

const runsIn = (path: string): string[] => {
  const document: unknown = parse(readFileSync(path, "utf8"));
  const jobs = at(document, "jobs");
  const stepLists = [
    at(document, "runs", "steps"),
    ...Object.values(isObject(jobs) ? jobs : {}).map((job) => at(job, "steps")),
  ];
  return stepLists
    .flatMap(stepsOf)
    .flatMap((step) => (typeof step.run === "string" ? [step.run] : []));
};

const assertSafeEnv = (env: unknown) => {
  if (!isObject(env)) {
    return;
  }
  for (const key of Object.keys(env)) {
    expect(FORBIDDEN_ENV_KEYS.has(key)).toBe(false);
  }
};

const assertWorkflowStep = (jobName: string, step: Record<string, unknown>) => {
  expect(Object.keys(step).filter((key) => !ALLOWED_WORKFLOW_STEP_KEYS.has(key))).toEqual([]);
  assertSafeEnv(step.env);
  if (step.if !== undefined) {
    const stepKey = `${jobName}:${typeof step.id === "string" ? step.id : String(step.run)}`;
    expect(step.if).toBe(ALLOWED_STEP_IFS.get(stepKey));
  }
};

const assertWorkflowJob = (name: string, job: unknown): boolean => {
  expect(isObject(job)).toBe(true);
  if (!isObject(job)) {
    return false;
  }
  expect(Object.keys(job).filter((key) => !ALLOWED_JOB_KEYS.has(key))).toEqual([]);
  if (job.needs === undefined) {
    expect(job.if).toBeUndefined();
  }
  for (const step of stepsOf(job.steps)) {
    assertWorkflowStep(name, step);
  }
  return job.needs !== undefined;
};

const assertActionStep = (step: Record<string, unknown>, index: number) => {
  expect(Object.keys(step).filter((key) => !ALLOWED_ACTION_STEP_KEYS.has(key))).toEqual([]);
  assertSafeEnv(step.env);
  if (step.shell !== undefined) {
    expect(step.shell).toBe("bash");
  }
  expect(step.if).toBe(index >= 3 ? "inputs.tools != ''" : undefined);
};

describe("workflow steps", () => {
  it("run one command each, so every longer script lives in a checked shell file", () => {
    const runs = files.flatMap(runsIn);
    expect(runs.length).toBeGreaterThan(0);
    const shellOf = (run: string) => run.trim().replaceAll(/\$\{\{.*?\}\}/g, "");
    expect(runs.filter((run) => /[\n;|&]/.test(shellOf(run)))).toEqual([]);
  });

  it("enforces an explicit key, condition, and env allow-list across all workflows and actions", () => {
    expect(workflowFiles).toEqual([".github/workflows/checks.yml"]);
    const checks: unknown = parse(readFileSync(".github/workflows/checks.yml", "utf8"));
    expect(isObject(checks)).toBe(true);
    if (!isObject(checks)) {
      return;
    }
    expect(Object.keys(checks).filter((key) => !ALLOWED_WORKFLOW_KEYS.has(key))).toEqual([]);

    const jobs = checks.jobs;
    expect(isObject(jobs)).toBe(true);
    if (!isObject(jobs)) {
      return;
    }

    const gatedNames = Object.entries(jobs)
      .filter(([name, job]) => assertWorkflowJob(name, job))
      .map(([name]) => name);

    expect(gatedNames.sort()).toEqual(["model", "scorecard"]);
    expect(jobs.model).toEqual(EXPECTED_MODEL_JOB);
    expect(jobs.scorecard).toEqual(EXPECTED_SCORECARD_JOB);

    const action: unknown = parse(readFileSync(".github/actions/setup/action.yml", "utf8"));
    const actionSteps = stepsOf(at(action, "runs", "steps"));
    expect(actionSteps).toHaveLength(5);
    actionSteps.forEach(assertActionStep);
  });

  it("keeps the model-shard matrix in sync with MODEL_GROUPS", () => {
    const checks: unknown = parse(readFileSync(".github/workflows/checks.yml", "utf8"));
    const matrixGroups = at(checks, "jobs", "model-shard", "strategy", "matrix", "group");
    expect(matrixGroups).toEqual([...MODEL_GROUPS]);
  });
});
