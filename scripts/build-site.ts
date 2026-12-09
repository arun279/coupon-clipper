import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { at } from "../src/shape.ts";
import { packageExtension } from "./package.ts";

const SITE_SRC = "site";
const SITE_DIST = "dist-site";

const SITE_HEADERS = [
  "/*",
  "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  "  X-Frame-Options: DENY",
  "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()",
  "  Cross-Origin-Opener-Policy: same-origin",
  "",
  "/coupon-clipper.zip",
  '  Content-Disposition: attachment; filename="coupon-clipper.zip"',
  "  Cache-Control: no-cache",
  "",
].join("\n");

export const buildSite = async (): Promise<void> => {
  await packageExtension();

  const manifest: unknown = JSON.parse(readFileSync("static/manifest.json", "utf8"));
  const version = at(manifest, "version");
  if (typeof version !== "string" || version === "") {
    throw new Error("static/manifest.json missing valid version");
  }
  const html = readFileSync(join(SITE_SRC, "index.html"), "utf8");
  if (!html.includes(`<span id="latest">${version}</span>`)) {
    throw new Error(`site/index.html latest version does not match manifest version ${version}`);
  }

  rmSync(SITE_DIST, { recursive: true, force: true });
  mkdirSync(SITE_DIST, { recursive: true });
  copyFileSync(join(SITE_SRC, "index.html"), join(SITE_DIST, "index.html"));
  copyFileSync("static/icons/icon-32.png", join(SITE_DIST, "icon-32.png"));
  copyFileSync("coupon-clipper.zip", join(SITE_DIST, "coupon-clipper.zip"));
  writeFileSync(join(SITE_DIST, "_headers"), SITE_HEADERS);

  await build({
    entryPoints: [join(SITE_SRC, "install.ts")],
    outfile: join(SITE_DIST, "install.js"),
    bundle: true,
    minify: true,
    format: "esm",
    target: ["chrome120", "safari16", "firefox120"],
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
  });

  await build({
    entryPoints: [join(SITE_SRC, "install.css")],
    outfile: join(SITE_DIST, "install.css"),
    bundle: false,
    minify: true,
    target: ["chrome120", "safari16", "firefox120"],
    sourcemap: false,
    legalComments: "none",
  });
};

if (process.argv[1]?.endsWith("build-site.ts") === true) {
  await buildSite();
}
