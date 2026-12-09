import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareVersions, parseVersion, resolveUpdateNotice } from "../site/version.ts";
import { at, isObject } from "../src/shape.ts";

describe("site version parsing and update notice", () => {
  it("parses valid Chrome manifest versions and rejects invalid strings", () => {
    expect(parseVersion("0")).toEqual([0]);
    expect(parseVersion("1.0.0")).toEqual([1, 0, 0]);
    expect(parseVersion("65535.0.12.345")).toEqual([65535, 0, 12, 345]);

    expect(parseVersion("")).toBeNull();
    expect(parseVersion("1.2.3.4.5")).toBeNull();
    expect(parseVersion("01.0.0")).toBeNull();
    expect(parseVersion("65536.0.0")).toBeNull();
    expect(parseVersion("-1.0.0")).toBeNull();
    expect(parseVersion("1.0.a")).toBeNull();
    expect(parseVersion("1..0")).toBeNull();
  });

  it("compares version tuples numerically with zero-padding for shorter tuples", () => {
    expect(compareVersions([1, 0, 0], [1, 0])).toBe(0);
    expect(compareVersions([1, 0], [1, 0, 0])).toBe(0);
    expect(compareVersions([1, 0], [1, 0, 1])).toBe(-1);
    expect(compareVersions([1, 0, 1], [1, 0])).toBe(1);
    expect(compareVersions([0, 9, 9], [1, 0, 0])).toBe(-1);
    expect(compareVersions([1, 0, 0], [0, 9, 9])).toBe(1);
    expect(compareVersions([1, 2], [1, 10])).toBe(-1);
    expect(compareVersions([1, 10], [1, 2])).toBe(1);
    expect(compareVersions([1, 0, 0], [1, 0, 1])).toBe(-1);
  });

  it("resolves update-ready, update-none, and null cleanly", () => {
    expect(resolveUpdateNotice(null, "1.0.0")).toBeNull();
    expect(resolveUpdateNotice("bad", "1.0.0")).toBeNull();
    expect(resolveUpdateNotice("1.0.0", "bad")).toBeNull();
    expect(resolveUpdateNotice("0.9.9", "1.0.0")).toBe("update-ready");
    expect(resolveUpdateNotice("1.0.0", "1.0.0")).toBe("update-none");
    expect(resolveUpdateNotice("1.0.1", "1.0.0")).toBe("update-none");
  });
});

describe("install site copy rubric, wrangler config, and built assets", () => {
  it("enforces copy rules and version parity across site/index.html and static/popup.html", () => {
    const manifest: unknown = JSON.parse(readFileSync("static/manifest.json", "utf8"));
    const version = at(manifest, "version");
    expect(typeof version).toBe("string");
    if (typeof version !== "string") {
      return;
    }

    const siteHtml = readFileSync("site/index.html", "utf8");
    const popupHtml = readFileSync("static/popup.html", "utf8");

    expect(siteHtml).toContain(`<span id="latest">${version}</span>`);
    expect(siteHtml).toContain('href="coupon-clipper.zip"');
    expect(siteHtml).toContain("15 to 20 seconds");
    expect(siteHtml).not.toMatch(/[\u2013\u2014]/);
    expect(popupHtml).not.toMatch(/[\u2013\u2014]/);
    expect(siteHtml.toLowerCase()).not.toContain("browser history");
    expect(siteHtml.toLowerCase()).not.toContain("4 minutes");
    expect(popupHtml.toLowerCase()).not.toContain("4 minutes");
  });

  it("pins wrangler.json to Workers Static Assets for coupon-clipper (never Pages)", () => {
    const raw: unknown = JSON.parse(readFileSync("wrangler.json", "utf8"));
    expect(isObject(raw)).toBe(true);
    if (!isObject(raw)) {
      return;
    }
    expect(raw.name).toBe("coupon-clipper");
    expect(raw.workers_dev).toBe(true);
    expect(raw.preview_urls).toBe(false);
    expect(raw.assets).toEqual({
      directory: "./dist-site",
      not_found_handling: "none",
    });
    expect("pages_build_output_dir" in raw).toBe(false);
  });

  it("emits dist-site artifacts with strict CSP headers and a byte-identical zip", () => {
    expect(existsSync("dist-site/index.html")).toBe(true);
    expect(existsSync("dist-site/install.css")).toBe(true);
    expect(existsSync("dist-site/install.js")).toBe(true);
    expect(existsSync("dist-site/icon-32.png")).toBe(true);
    expect(existsSync("dist-site/coupon-clipper.zip")).toBe(true);

    const headers = readFileSync("dist-site/_headers", "utf8");
    expect(headers).toContain("Content-Security-Policy:");
    expect(headers).not.toContain("unsafe-inline");
    expect(headers).not.toContain("unsafe-eval");
    expect(headers).toContain("X-Content-Type-Options: nosniff");
    expect(headers).toContain("Referrer-Policy: no-referrer");
    expect(headers).toContain("frame-ancestors 'none'");
    expect(headers).toContain('Content-Disposition: attachment; filename="coupon-clipper.zip"');

    const rootZip = readFileSync("coupon-clipper.zip");
    const siteZip = readFileSync("dist-site/coupon-clipper.zip");
    expect(siteZip.equals(rootZip)).toBe(true);
  });
});
