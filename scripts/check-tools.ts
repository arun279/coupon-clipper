import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { at } from "../src/shape.ts";

const MANIFEST = ".github/actions/setup/tools.json";
const manifest: unknown = JSON.parse(readFileSync(MANIFEST, "utf8"));

const problems = process.argv.slice(2).flatMap((tool) => {
  const pinned = /\/download\/v?(\d+\.\d+\.\d+)\//.exec(String(at(manifest, tool, "url")))?.[1];
  const installed = execFileSync(tool, ["--version"]).toString().trim();
  const matches =
    pinned !== undefined &&
    new RegExp(`(^|[^\\d.])${pinned.replaceAll(".", "\\.")}($|[^\\d.])`).test(installed);
  return matches
    ? []
    : [`${tool}: ${MANIFEST} pins ${pinned ?? "no version"}, found "${installed}"\n`];
});

if (problems.length > 0) {
  process.stderr.write(
    ["Install the tool versions CI uses, so local and CI gates agree:\n", ...problems].join(""),
  );
  process.exitCode = 1;
}
