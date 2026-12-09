import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildExtension } from "./build.ts";
import { buildZip, type ZipEntry } from "./zip.ts";

const DIST = "dist";
const ZIP_PATH = "coupon-clipper.zip";

const collectDistEntries = (dir: string, prefix = ""): ZipEntry[] => {
  const entries: ZipEntry[] = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    const rel = prefix === "" ? item.name : `${prefix}/${item.name}`;
    if (item.isDirectory()) {
      entries.push(...collectDistEntries(full, rel));
    } else {
      entries.push({ name: rel, data: readFileSync(full) });
    }
  }
  return entries;
};

export const packageExtension = async (): Promise<Buffer> => {
  await buildExtension();
  const archive = buildZip(collectDistEntries(DIST));
  writeFileSync(ZIP_PATH, archive);
  return archive;
};

if (process.argv[1]?.endsWith("package.ts") === true) {
  const archive = await packageExtension();
  process.stdout.write(`wrote ${ZIP_PATH} (${String(archive.length)} B)\n`);
}
