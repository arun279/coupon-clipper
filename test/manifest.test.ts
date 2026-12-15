import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TokenType, tokenize } from "@csstools/css-tokenizer";
import { describe, expect, it } from "vitest";
import { pngComments } from "../scripts/comment-counters.ts";
import { at, isObject } from "../src/shape.ts";

const ALLOWED_MANIFEST_KEYS = [
  "action",
  "background",
  "description",
  "host_permissions",
  "icons",
  "incognito",
  "manifest_version",
  "minimum_chrome_version",
  "name",
  "permissions",
  "short_name",
  "version",
];

const pngDimensions = (bytes: Buffer): { readonly width: number; readonly height: number } => ({
  width: bytes.readUInt32BE(16),
  height: bytes.readUInt32BE(20),
});

describe("MV3 manifest policy and icon assets", () => {
  it("enforces least privilege, exact keys, MV3 security defaults, and clean icon dimensions", () => {
    const manifest: unknown = JSON.parse(readFileSync("static/manifest.json", "utf8"));
    expect(isObject(manifest)).toBe(true);
    if (!isObject(manifest)) {
      return;
    }

    expect(Object.keys(manifest).sort()).toEqual(ALLOWED_MANIFEST_KEYS);
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe("Coupon Clipper for Kroger");
    expect(manifest.short_name).toBe("Coupon Clipper");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.minimum_chrome_version).toBe("150");
    expect(manifest.incognito).toBe("not_allowed");
    expect(manifest.permissions).toEqual(["alarms", "scripting", "storage"]);
    expect(manifest.host_permissions).toEqual(["https://www.kroger.com/*"]);
    expect(manifest.background).toEqual({ service_worker: "background.js", type: "module" });
    expect(manifest.action).toEqual({
      default_title: "Coupon Clipper",
      default_popup: "popup.html",
      default_icon: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
      },
    });
    expect(manifest.icons).toEqual({
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png",
    });

    expect(existsSync("static/popup.html")).toBe(true);
    expect(existsSync("static/popup.css")).toBe(true);

    const icons = at(manifest, "icons");
    expect(isObject(icons)).toBe(true);
    if (!isObject(icons)) {
      return;
    }
    for (const [sizeText, relPath] of Object.entries(icons)) {
      expect(typeof relPath).toBe("string");
      if (typeof relPath !== "string") {
        continue;
      }
      const bytes = readFileSync(join("static", relPath));
      const expected = Number(sizeText);
      expect(pngDimensions(bytes)).toEqual({ width: expected, height: expected });
      expect(pngComments(bytes)).toBe(0);
    }
  });

  it("forbids viewport-relative CSS units in static/popup.css", () => {
    const viewportUnit = /^[sld]?v(?:w|h|i|b|min|max)$/;
    const collectDimensions = (css: string) =>
      tokenize({ css }).flatMap((token) =>
        token[0] === TokenType.Dimension ? [token[4].unit.toLowerCase()] : [],
      );

    expect(
      collectDimensions(
        "body { width: 22.5rem; max-width: 100vw; height: 50dvh; min-width: 10vmin; }",
      ).filter((unit) => viewportUnit.test(unit)),
    ).toEqual(["vw", "dvh", "vmin"]);

    const units = collectDimensions(readFileSync("static/popup.css", "utf8"));
    expect(units.length).toBeGreaterThan(0);
    expect(units.filter((unit) => viewportUnit.test(unit))).toEqual([]);
  });
});
