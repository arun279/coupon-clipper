import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const manifest: unknown = JSON.parse(readFileSync("static/manifest.json", "utf8"));

const files = (value: unknown): string[] => {
  if (typeof value === "string") {
    return /\.(js|html|png)$/.test(value) ? [value] : [];
  }
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(files) : [];
};

describe("manifest", () => {
  it("asks for exactly what the plan allows and nothing else", () => {
    const { version, description, ...rest }: Record<string, unknown> =
      typeof manifest === "object" && manifest !== null ? { ...manifest } : {};
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(description).toMatch(/\. Not made by or affiliated with Kroger\.$/);
    expect(rest).toEqual({
      manifest_version: 3,
      name: "Coupon Clipper for Kroger",
      short_name: "Coupon Clipper",
      minimum_chrome_version: "150",
      incognito: "not_allowed",
      permissions: ["scripting", "storage", "alarms"],
      host_permissions: ["https://www.kroger.com/*"],
      background: { service_worker: "background.js", type: "module" },
      action: {
        default_title: "Coupon Clipper",
        default_popup: "popup.html",
        default_icon: { "16": "icons/icon-16.png", "32": "icons/icon-32.png" },
      },
      icons: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
        "48": "icons/icon-48.png",
        "128": "icons/icon-128.png",
      },
      content_security_policy: {
        extension_pages:
          "script-src 'self'; object-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'",
      },
    });
  });

  it("names only files the package ships", () => {
    const shipped = files(manifest).map((file) =>
      file.endsWith(".js") ? `src/${file.replace(/\.js$/, ".ts")}` : `static/${file}`,
    );
    expect(shipped.filter((file) => !existsSync(file))).toEqual([]);
  });
});
