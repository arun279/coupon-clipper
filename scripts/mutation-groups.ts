export const MUTATION_GROUPS = {
  engine: [
    "src/kroger.ts",
    "src/marks.ts",
    "src/shape.ts",
    "src/state.ts",
    "src/messages.ts",
    "src/transport.ts",
    "src/verdicts.ts",
    "src/run.ts",
    "src/worker.ts",
  ],
  ui: [
    "src/view.ts",
    "src/popup.ts",
    "src/popup-render.ts",
    "src/background.ts",
    "src/popup-page.ts",
    "site/version.ts",
    "site/install.ts",
  ],
  scripts: [
    "scripts/mutation-score.ts",
    "scripts/comment-counters.ts",
    "scripts/tlc-verdict.ts",
    "scripts/scorecard.ts",
    "scripts/size-budget.ts",
    "scripts/architecture.ts",
    "scripts/trace-format.ts",
    "scripts/zip.ts",
  ],
} as const;

export type MutationGroup = keyof typeof MUTATION_GROUPS;

export const MUTATION_GROUP_NAMES: readonly MutationGroup[] = ["engine", "ui", "scripts"];

export const isMutationGroup = (value: string | undefined): value is MutationGroup =>
  value === "engine" || value === "ui" || value === "scripts";

export const expectedMutatedFiles = (group?: MutationGroup): ReadonlySet<string> =>
  new Set(group === undefined ? Object.values(MUTATION_GROUPS).flat() : MUTATION_GROUPS[group]);
