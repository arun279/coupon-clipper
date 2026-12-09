import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const DIST = "dist";
const STATIC = "static";

const copyStaticTree = (fromDir: string, toDir: string) => {
  mkdirSync(toDir, { recursive: true });
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const srcPath = join(fromDir, entry.name);
    const dstPath = join(toDir, entry.name);
    if (entry.isDirectory()) {
      copyStaticTree(srcPath, dstPath);
    } else if (!entry.name.endsWith(".css")) {
      copyFileSync(srcPath, dstPath);
    }
  }
};

export const buildExtension = async () => {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
  copyStaticTree(STATIC, DIST);

  const manifestText = JSON.stringify(
    JSON.parse(readFileSync(join(STATIC, "manifest.json"), "utf8")),
  );
  writeFileSync(join(DIST, "manifest.json"), manifestText);

  await build({
    entryPoints: {
      background: "src/background.ts",
      popup: "src/popup-page.ts",
    },
    outdir: DIST,
    bundle: true,
    minify: true,
    format: "esm",
    target: ["chrome150"],
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
  });

  await build({
    entryPoints: [join(STATIC, "popup.css")],
    outfile: join(DIST, "popup.css"),
    bundle: false,
    minify: true,
    target: ["chrome150"],
    sourcemap: false,
    legalComments: "none",
  });
};

if (process.argv[1]?.endsWith("build.ts") === true) {
  await buildExtension();
}
