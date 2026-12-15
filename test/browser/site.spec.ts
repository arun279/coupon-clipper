import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, resolve } from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import {
  type Browser,
  test as base,
  chromium,
  expect,
  type Page,
  type Response,
} from "@playwright/test";

import { at } from "../../src/shape.ts";

const SITE_DIST = resolve("dist-site");

const readManifestVersion = (): string => {
  const version = at(JSON.parse(readFileSync("static/manifest.json", "utf8")), "version");
  if (typeof version !== "string") {
    throw new Error("Missing string version in static/manifest.json");
  }
  return version;
};

const MANIFEST_VERSION = readManifestVersion();

const EXPECTED_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

interface HeaderRule {
  readonly path: string;
  readonly headers: Array<readonly [string, string]>;
}

const MIME_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".png", "image/png"],
  [".zip", "application/zip"],
]);

const parseHeadersFile = (raw: string): HeaderRule[] => {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    if (!line.startsWith(" ")) {
      current = { path: line.trim(), headers: [] };
      rules.push(current);
      continue;
    }
    const colon = line.indexOf(":");
    if (current !== null && colon > 0) {
      current.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  return rules;
};

const applyHeaders = (
  setHeader: (name: string, value: string) => void,
  rules: readonly HeaderRule[],
  pathname: string,
) => {
  for (const rule of rules) {
    if (rule.path !== "/*" && rule.path !== pathname) {
      continue;
    }
    for (const [name, value] of rule.headers) {
      setHeader(name, value);
    }
  }
};

const startSiteServer = async (): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> => {
  const headerRules = parseHeadersFile(readFileSync(join(SITE_DIST, "_headers"), "utf8"));
  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const rel = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname;
    const target = resolve(SITE_DIST, `.${rel}`);
    if (!target.startsWith(`${SITE_DIST}/`) || !existsSync(target) || rel === "/_headers") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    applyHeaders((name, value) => res.setHeader(name, value), headerRules, reqUrl.pathname);
    res.setHeader("content-type", MIME_TYPES.get(extname(target)) ?? "application/octet-stream");
    res.end(readFileSync(target));
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Site server did not bind to TCP port");
  }
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
};

interface SiteFixture {
  readonly baseUrl: string;
  readonly browser: Browser;
}

const watchPageErrors = (page: Page, errors: string[]) => {
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
};

const assertSecurityHeaders = (response: Response | null) => {
  expect(response).not.toBeNull();
  if (response === null) {
    return;
  }
  const headers = response.headers();
  expect(headers["content-security-policy"]).toBe(EXPECTED_CSP);
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["permissions-policy"]).toBe(
    "camera=(), microphone=(), geolocation=(), payment=()",
  );
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
};

const test = base.extend<{ site: SiteFixture }>({
  site: async ({ browserName: _fixtureScope }, use) => {
    let server: Awaited<ReturnType<typeof startSiteServer>> | null = null;
    let browser: Browser | null = null;
    try {
      server = await startSiteServer();
      const args = [
        "--use-mock-keychain",
        "--password-store=basic",
        "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1",
      ];
      if (process.platform === "linux" && process.env.CI === "true") {
        args.push("--no-sandbox");
      }
      browser = await chromium.launch({ channel: "chromium", args });
      await use({ baseUrl: server.baseUrl, browser });
    } finally {
      await browser?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
    }
  },
});

const scanPage = async (page: Page, scheme: "light" | "dark", label: string) => {
  await page.emulateMedia({ colorScheme: scheme });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow, `horizontal overflow in ${label} (${scheme})`).toBe(false);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.passes.length, `axe passes in ${label} (${scheme})`).toBeGreaterThan(0);
  expect(
    axe.violations,
    `axe violations in ${label} (${scheme}): ${JSON.stringify(axe.violations)}`,
  ).toEqual([]);
};

test.describe("install page accessibility, CSP, interactive flows, and zip download", () => {
  test("enforces strict CSP headers and passes axe scans across desktop and mobile", async ({
    site,
  }) => {
    const errors: string[] = [];
    const desktop = await site.browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0",
    });
    try {
      const page = await desktop.newPage();
      watchPageErrors(page, errors);
      const navResponse = await page.goto(site.baseUrl);
      assertSecurityHeaders(navResponse);
      await expect(page.locator("#b-edge")).toBeChecked();
      await scanPage(page, "light", "desktop-edge");
      await scanPage(page, "dark", "desktop-edge");

      await page.locator("#b-chrome").check();
      await expect(page.locator("#addr-chrome")).toBeVisible();
      await scanPage(page, "light", "desktop-chrome");
      await scanPage(page, "dark", "desktop-chrome");

      const cspPage = await desktop.newPage();
      cspPage.on("pageerror", (err) => {
        errors.push(`pageerror: ${err.message}`);
      });
      await cspPage.goto(site.baseUrl);
      const cspResult = await cspPage.evaluate(
        () =>
          new Promise<{ directive: string; ran: boolean }>((resolveProbe) => {
            document.addEventListener(
              "securitypolicyviolation",
              (event) => {
                resolveProbe({
                  directive: event.effectiveDirective,
                  ran: document.documentElement.dataset.cspBroken === "yes",
                });
              },
              { once: true },
            );
            const script = document.createElement("script");
            script.textContent = 'document.documentElement.dataset.cspBroken = "yes";';
            document.head.append(script);
          }),
      );
      expect(cspResult.ran).toBe(false);
      expect(cspResult.directive).toContain("script-src");
    } finally {
      await desktop.close();
    }

    const mobile = await site.browser.newContext({
      viewport: { width: 375, height: 812 },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      isMobile: true,
    });
    try {
      const phonePage = await mobile.newPage();
      watchPageErrors(phonePage, errors);
      await phonePage.addInitScript(() => {
        Object.defineProperty(navigator, "share", { value: undefined });
      });
      await phonePage.goto(`${site.baseUrl}/?have=0.9.0#update`);
      await expect(phonePage.locator("#phone")).toBeVisible();
      await expect(phonePage.locator("#copy-link")).toBeVisible();
      await expect(phonePage.locator("#share")).toBeHidden();
      await expect(phonePage.locator("#update-ready")).toBeInViewport({ ratio: 1 });
      await scanPage(phonePage, "light", "mobile-phone");
      await scanPage(phonePage, "dark", "mobile-phone");

      await phonePage.goto(`${site.baseUrl}/?have=${MANIFEST_VERSION}#update`);
      await expect(phonePage.locator("#update-none")).toBeInViewport({ ratio: 1 });
      await expect(phonePage.locator("#update-ready")).toBeHidden();

      const sharePage = await mobile.newPage();
      watchPageErrors(sharePage, errors);
      await sharePage.addInitScript(() => {
        Object.defineProperty(navigator, "share", {
          value: (data: { title?: string; url?: string }) => {
            document.documentElement.dataset.shared = JSON.stringify(data);
            return Promise.resolve();
          },
        });
      });
      await sharePage.goto(site.baseUrl);
      await expect(sharePage.locator("#share")).toBeVisible();
      await expect(sharePage.locator("#copy-link")).toBeHidden();
      await sharePage.locator("#share").click();
      await expect
        .poll(() => sharePage.evaluate(() => document.documentElement.dataset.shared))
        .toBe(JSON.stringify({ title: "Coupon Clipper", url: site.baseUrl }));
    } finally {
      await mobile.close();
    }

    expect(errors).toEqual([]);
  });

  test("shows in-viewport update notices, copy fallbacks, browser detection, and exact zip", async ({
    site,
  }) => {
    const errors: string[] = [];
    const context = await site.browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    try {
      const page = await context.newPage();
      watchPageErrors(page, errors);

      await page.goto(`${site.baseUrl}/?have=0.9.0#update`);
      await expect(page.locator("#update-ready")).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#update-none")).toBeHidden();
      await scanPage(page, "light", "desktop-update-ready");
      await scanPage(page, "dark", "desktop-update-ready");

      await page.goto(`${site.baseUrl}/?have=${MANIFEST_VERSION}#update`);
      await expect(page.locator("#update-none")).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#update-ready")).toBeHidden();

      await page.goto(`${site.baseUrl}/?have=not-a-version`);
      await expect(page.locator("#update-ready")).toBeHidden();
      await expect(page.locator("#update-none")).toBeHidden();

      await page.locator("#b-edge").check();
      const copyBtn = page.locator('button[data-copy="edge://extensions"]');
      await copyBtn.click();
      await expect(copyBtn).toHaveText("Copied");
      await expect(page.locator("#say")).toHaveText("Copied edge://extensions");

      const fallbackPage = await context.newPage();
      watchPageErrors(fallbackPage, errors);
      await fallbackPage.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: () => Promise.reject(new Error("denied")) },
        });
      });
      await fallbackPage.goto(site.baseUrl);
      await fallbackPage.locator("#b-chrome").check();
      await fallbackPage.locator('button[data-copy="chrome://extensions"]').click();
      await expect(fallbackPage.locator("#say")).toHaveText(
        "Copy didn't work. The text is selected so you can copy it yourself.",
      );
      const selected = await fallbackPage.evaluate(() => getSelection()?.toString() ?? "");
      expect(selected).toBe("chrome://extensions");

      const noClipboardPage = await context.newPage();
      watchPageErrors(noClipboardPage, errors);
      await noClipboardPage.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined });
      });
      await noClipboardPage.goto(site.baseUrl);
      await noClipboardPage.locator("#b-edge").check();
      await noClipboardPage.locator('button[data-copy="edge://extensions"]').click();
      await expect(noClipboardPage.locator("#say")).toHaveText(
        "Copy didn't work. The text is selected so you can copy it yourself.",
      );
      const absentSelected = await noClipboardPage.evaluate(() => getSelection()?.toString() ?? "");
      expect(absentSelected).toBe("edge://extensions");

      const response = await context.request.get(`${site.baseUrl}/coupon-clipper.zip`);
      expect(response.status()).toBe(200);
      expect(response.headers()["content-disposition"]).toBe(
        'attachment; filename="coupon-clipper.zip"',
      );
      expect(response.headers()["cache-control"]).toBe("no-cache");
      const downloaded = await response.body();
      expect(downloaded.equals(readFileSync("coupon-clipper.zip"))).toBe(true);

      const headersRes = await context.request.get(`${site.baseUrl}/_headers`);
      expect(headersRes.status()).toBe(404);
      const missingRes = await context.request.get(`${site.baseUrl}/missing`);
      expect(missingRes.status()).toBe(404);

      const chromeContext = await site.browser.newContext({
        viewport: { width: 1280, height: 800 },
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
      });
      try {
        const chromePage = await chromeContext.newPage();
        watchPageErrors(chromePage, errors);
        await chromePage.goto(site.baseUrl);
        await expect(chromePage.locator("#b-chrome")).toBeChecked();
      } finally {
        await chromeContext.close();
      }
    } finally {
      await context.close();
    }
    expect(errors).toEqual([]);
  });
});
