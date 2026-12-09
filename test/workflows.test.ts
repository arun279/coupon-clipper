import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MUTATION_GROUP_NAMES } from "../scripts/mutation-groups.ts";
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

const ALLOWED_NON_AGGREGATOR_STEP_IFS = new Map<string, string>([
  ["gates:node scripts/emit-metrics.ts coverage", expr("!cancelled()")],
  ["gates:node scripts/emit-metrics.ts bundle", expr("!cancelled()")],
  ["gates:pnpm fuzz", "github.event_name == 'push'"],
  ["browser:node scripts/emit-metrics.ts browser", expr("!cancelled()")],
  ...MUTATION_GROUP_NAMES.map((group): readonly [string, string] => [
    `mutation-${group}:node scripts/emit-metrics.ts mutation`,
    expr("!cancelled()"),
  ]),
]);

const ALLOWED_NON_AGGREGATOR_STEP_ENVS = new Map<string, Record<string, string>>([
  ["model-shard:pnpm model", { MODEL_GROUP: expr("matrix.group") }],
  ...MUTATION_GROUP_NAMES.flatMap(
    (group): ReadonlyArray<readonly [string, Record<string, string>]> => [
      [`mutation-${group}:node scripts/run-mutation-shard.ts`, { MUTATION_GROUP: group }],
      [`mutation-${group}:node scripts/check-mutation.ts`, { MUTATION_GROUP: group }],
    ],
  ),
]);

const NODE_SETUP_STEPS = [
  {
    uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    with: { "persist-credentials": false },
  },
  {
    uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    with: { "node-version-file": "package.json", "package-manager-cache": false },
  },
];

const EXPECTED_MUTATION_JOB = {
  "runs-on": "ubuntu-24.04",
  "timeout-minutes": 5,
  needs: MUTATION_GROUP_NAMES.map((group) => `mutation-${group}`),
  if: expr("always()"),
  outputs: { mutation: expr("steps.merge.outputs.summary") },
  permissions: { contents: "read" },
  steps: [
    ...NODE_SETUP_STEPS,
    {
      id: "merge",
      env: {
        ENGINE_RESULT: expr("needs.mutation-engine.result"),
        UI_RESULT: expr("needs.mutation-ui.result"),
        SCRIPTS_RESULT: expr("needs.mutation-scripts.result"),
        ENGINE_JSON: expr("needs.mutation-engine.outputs.mutation"),
        UI_JSON: expr("needs.mutation-ui.outputs.mutation"),
        SCRIPTS_JSON: expr("needs.mutation-scripts.outputs.mutation"),
      },
      run: "node scripts/emit-metrics.ts mutation-merge",
    },
  ],
};

const EXPECTED_MODEL_SHARD_STRATEGY = {
  "fail-fast": false,
  matrix: { group: [...MODEL_GROUPS] },
};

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
  needs: ["gates", "mutation", "security", "model", "browser"],
  if: expr("!cancelled() && github.event_name == 'pull_request'"),
  permissions: { contents: "read", "pull-requests": "write" },
  steps: [
    ...NODE_SETUP_STEPS,
    {
      id: "render",
      env: {
        HEAD_SHA: expr("github.event.pull_request.head.sha"),
        GATES_RESULT: expr("needs.gates.result"),
        MUTATION_RESULT: expr("needs.mutation.result"),
        SECURITY_RESULT: expr("needs.security.result"),
        MODEL_RESULT: expr("needs.model.result"),
        BROWSER_RESULT: expr("needs.browser.result"),
        COVERAGE_JSON: expr("needs.gates.outputs.coverage"),
        BUNDLE_JSON: expr("needs.gates.outputs.bundle"),
        MUTATION_JSON: expr("needs.mutation.outputs.mutation"),
        BROWSER_JSON: expr("needs.browser.outputs.browser"),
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
        BROWSER: expr("needs.browser.result"),
        SCORECARD: expr("steps.render.outputs.status"),
      },
      run: 'scripts/check-job-results.sh "$GATES" "$MUTATION" "$SECURITY" "$MODEL" "$BROWSER" "$SCORECARD"',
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

const assertNonAggregatorStep = (jobName: string, step: Record<string, unknown>) => {
  expect(Object.keys(step).filter((key) => !ALLOWED_WORKFLOW_STEP_KEYS.has(key))).toEqual([]);
  const runKey = `${jobName}:${typeof step.run === "string" ? step.run : ""}`;
  expect(step.if).toBe(ALLOWED_NON_AGGREGATOR_STEP_IFS.get(runKey));
  expect(step.env).toEqual(ALLOWED_NON_AGGREGATOR_STEP_ENVS.get(runKey));
};

const assertWorkflowJob = (name: string, job: unknown): boolean => {
  expect(isObject(job)).toBe(true);
  if (!isObject(job)) {
    return false;
  }
  expect(Object.keys(job).filter((key) => !ALLOWED_JOB_KEYS.has(key))).toEqual([]);
  if (name === "model-shard") {
    expect(job.strategy).toEqual(EXPECTED_MODEL_SHARD_STRATEGY);
  } else {
    expect(job.strategy).toBeUndefined();
  }
  if (job.needs !== undefined) {
    return true;
  }
  expect(job.if).toBeUndefined();
  for (const step of stepsOf(job.steps)) {
    assertNonAggregatorStep(name, step);
  }
  return false;
};

const assertActionStep = (step: Record<string, unknown>, index: number) => {
  expect(Object.keys(step).filter((key) => !ALLOWED_ACTION_STEP_KEYS.has(key))).toEqual([]);
  if (step.shell !== undefined) {
    expect(step.shell).toBe("bash");
  }
  expect(step.if).toBe(index >= 3 ? "inputs.tools != ''" : undefined);
  expect(step.env).toEqual(index === 4 ? { TOOLS: expr("inputs.tools") } : undefined);
};

describe("workflow steps", () => {
  it("run one command each, so every longer script lives in a checked shell file", () => {
    const runs = files.flatMap(runsIn);
    expect(runs.length).toBeGreaterThan(0);
    const shellOf = (run: string) => run.trim().replaceAll(/\$\{\{.*?\}\}/g, "");
    expect(runs.filter((run) => /[\n;|&]/.test(shellOf(run)))).toEqual([]);
  });

  it("enforces an exact allow-list of keys, conditions, env maps, strategy, and aggregator jobs", () => {
    expect(workflowFiles).toEqual([".github/workflows/checks.yml"]);
    expect(readdirSync(".github/actions")).toEqual(["setup"]);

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

    expect(gatedNames.sort()).toEqual(["model", "mutation", "scorecard"]);
    expect(jobs.model).toEqual(EXPECTED_MODEL_JOB);
    expect(jobs.mutation).toEqual(EXPECTED_MUTATION_JOB);
    expect(jobs.scorecard).toEqual(EXPECTED_SCORECARD_JOB);

    const action: unknown = parse(readFileSync(".github/actions/setup/action.yml", "utf8"));
    const actionSteps = stepsOf(at(action, "runs", "steps"));
    expect(actionSteps).toHaveLength(5);
    actionSteps.forEach(assertActionStep);
  });
});
