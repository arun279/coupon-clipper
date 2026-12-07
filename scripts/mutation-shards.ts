import { readFileSync } from "node:fs";

const SPLIT = "src/worker.ts";
const PARTS = 3;
const REST = ["src/**/*.ts", "!src/background.ts", "!src/popup-page.ts", `!${SPLIT}`].join(",");

const lines = readFileSync(SPLIT, "utf8").split("\n");
let inInterface = false;
const weights = lines.map((line) => {
  inInterface = (inInterface || /^(export )?interface /.test(line)) && line !== "}";
  return inInterface ? 0 : line.trim().length;
});
let sum = 0;
const reached = weights.map((weight) => {
  sum += weight;
  return sum;
});
const cuts = lines.flatMap((line, index) =>
  line === "" && lines[index + 1]?.startsWith("  const ") ? [index + 1] : [],
);
const share = (cut: number) => (reached[cut - 1] ?? 0) / sum;
const nearest = (target: number) =>
  cuts.reduce((best, cut) =>
    Math.abs(share(cut) - target) < Math.abs(share(best) - target) ? cut : best,
  );
const ends = [
  ...new Set(Array.from({ length: PARTS - 1 }, (_, part) => nearest((part + 1) / PARTS))),
  lines.length,
];
const shards = [
  { name: "core", mutate: REST },
  ...ends.map((end, part) => ({
    name: `worker-${part + 1}`,
    mutate: `${SPLIT}:${(ends[part - 1] ?? 0) + 1}-${end}`,
  })),
];
process.stdout.write(`shards=${JSON.stringify(shards)}\n`);
