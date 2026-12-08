import { readdirSync, readFileSync } from "node:fs";
import { defaultPolicy, validateArchitecture } from "./architecture.ts";

const sources = new Map(
  readdirSync("src")
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => {
      const path = `src/${name}`;
      return [path, readFileSync(path, "utf8")] as const;
    }),
);

const problems = validateArchitecture(sources, defaultPolicy());
if (problems.length > 0) {
  process.stderr.write(problems.map((line) => `FAIL architecture: ${line}\n`).join(""));
  process.exitCode = 1;
}
