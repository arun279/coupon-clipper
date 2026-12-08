import { collectSourceFiles, defaultPolicy, validateArchitecture } from "./architecture.ts";

const sources = collectSourceFiles("src");
const problems = validateArchitecture(sources, defaultPolicy());
if (problems.length > 0) {
  process.stderr.write(problems.map((line) => `FAIL architecture: ${line}\n`).join(""));
  process.exitCode = 1;
}
