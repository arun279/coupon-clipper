import { globSync, readFileSync } from "node:fs";

const SPLIT = "src/worker.ts";
const SPLIT_PARTS = 3;
const FILE_PARTS = 2;
const SKIPPED = ["src/background.ts", "src/popup-page.ts", SPLIT];

interface Bin {
  weight: number;
  files: readonly string[];
}

const weigh = (source: readonly string[]) => {
  let inInterface = false;
  return source.map((line) => {
    inInterface = (inInterface || /^(export )?interface /.test(line)) && line !== "}";
    return inInterface ? 0 : line.trim().length;
  });
};

const sumOf = (values: readonly number[]) => values.reduce((acc, value) => acc + value, 0);

const lines = readFileSync(SPLIT, "utf8").split("\n");
const weights = weigh(lines);
const sum = sumOf(weights);
const reached = weights.map((_, index) => sumOf(weights.slice(0, index + 1)));
const cuts = lines.flatMap((line, index) =>
  line === "" && lines[index + 1]?.startsWith("  const ") ? [index + 1] : [],
);
const share = (cut: number) => (reached[cut - 1] ?? 0) / sum;
const nearest = (target: number) =>
  cuts.reduce((best, cut) =>
    Math.abs(share(cut) - target) < Math.abs(share(best) - target) ? cut : best,
  );
const ends = [
  ...new Set(
    Array.from({ length: SPLIT_PARTS - 1 }, (_, part) => nearest((part + 1) / SPLIT_PARTS)),
  ),
  lines.length,
];

const bins = globSync("src/*.ts")
  .filter((file) => !SKIPPED.includes(file))
  .map((file) => ({ file, weight: sumOf(weigh(readFileSync(file, "utf8").split("\n"))) }))
  .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file))
  .reduce(
    (packed, { file, weight }) => {
      const lightest = packed.reduce((best, bin) => (bin.weight < best.weight ? bin : best));
      return packed.map((bin) =>
        bin === lightest ? { weight: bin.weight + weight, files: [...bin.files, file] } : bin,
      );
    },
    Array.from({ length: FILE_PARTS }, (): Bin => ({ weight: 0, files: [] })),
  );

export const shards = [
  ...bins.map((bin, part) => ({ name: `files-${part + 1}`, targets: [...bin.files].sort() })),
  ...ends.map((end, part) => ({
    name: `worker-${part + 1}`,
    targets: [`${SPLIT}:${(ends[part - 1] ?? 0) + 1}-${end}`],
  })),
];

if (import.meta.main) {
  process.stdout.write(`shards=${JSON.stringify(shards)}\n`);
}
