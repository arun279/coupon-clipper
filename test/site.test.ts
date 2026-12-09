import { readFileSync } from "node:fs";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareVersions, parseVersion, resolveUpdateNotice } from "../site/version.ts";
import { at, isObject } from "../src/shape.ts";

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

class MockElement {
  hidden = true;
  textContent: string | null = "";
  readonly dataset: Record<string, string | undefined>;
  readonly listeners = new Map<string, Array<() => void>>();

  constructor(dataset: Record<string, string | undefined> = {}) {
    this.dataset = dataset;
  }

  addEventListener(type: string, fn: () => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click() {
    for (const fn of this.listeners.get("click") ?? []) {
      fn();
    }
  }
}

class MockButton extends MockElement {}

class MockInput extends MockElement {
  checked = false;
}

interface InstallHarnessOptions {
  readonly search?: string;
  readonly origin?: string;
  readonly userAgent?: string;
  readonly latestText?: string | null;
  readonly includeLatest?: boolean;
  readonly includeNotices?: boolean;
  readonly includeSay?: boolean;
  readonly includePhone?: boolean;
  readonly includeShare?: boolean;
  readonly includeCopyLink?: boolean;
  readonly chromeControl?: MockElement | null;
  readonly share?: (data: { title: string; url: string }) => Promise<void>;
  readonly clipboard?: { writeText?: (text: string) => Promise<void> } | null;
  readonly copyNodes?: MockElement[];
  readonly extraIds?: Record<string, MockElement>;
  readonly selectionNull?: boolean;
}

const optionalElement = <T extends MockElement>(enabled: boolean | undefined, make: () => T) =>
  enabled === false ? null : make();

const buildElementMap = (opts: InstallHarnessOptions) => {
  const say = optionalElement(opts.includeSay, () => new MockElement());
  const latest = optionalElement(opts.includeLatest, () => new MockElement());
  if (latest !== null) {
    latest.textContent = opts.latestText === undefined ? "1.0.0" : opts.latestText;
  }
  const updateReady = optionalElement(opts.includeNotices, () => new MockElement());
  const updateNone = optionalElement(opts.includeNotices, () => new MockElement());
  const phone = optionalElement(opts.includePhone, () => new MockElement());
  const shareEl = optionalElement(opts.includeShare, () => new MockButton());
  const copyLink = optionalElement(opts.includeCopyLink, () => new MockButton());
  const chromeRadio = opts.chromeControl === undefined ? new MockInput() : opts.chromeControl;
  const byId = new Map<string, MockElement | null>([
    ["say", say],
    ["latest", latest],
    ["update-ready", updateReady],
    ["update-none", updateNone],
    ["phone", phone],
    ["share", shareEl],
    ["copy-link", copyLink],
    ["b-chrome", chromeRadio],
  ]);
  for (const [id, el] of Object.entries(opts.extraIds ?? {})) {
    byId.set(id, el);
  }
  return { byId, say, updateReady, updateNone, phone, shareEl, copyLink, chromeRadio };
};

const mountInstallPage = async (opts: InstallHarnessOptions = {}) => {
  const dataset: Record<string, string | undefined> = {};
  const docRoot = { dataset };
  const elements = buildElementMap(opts);
  const copyNodes = opts.copyNodes ?? [];
  const selectedNodes: MockElement[] = [];
  const addedRanges: unknown[] = [];
  let removeAllCount = 0;

  vi.stubGlobal("HTMLButtonElement", MockButton);
  vi.stubGlobal("HTMLInputElement", MockInput);
  vi.stubGlobal("location", {
    search: opts.search ?? "",
    origin: opts.origin ?? "https://coupon-clipper.arunkris.workers.dev",
  });
  vi.stubGlobal("navigator", {
    userAgent: opts.userAgent ?? "Mozilla/5.0 Chrome/150.0.0.0 Edg/150.0.0.0",
    share: opts.share,
    clipboard: opts.clipboard === null ? undefined : opts.clipboard,
  });
  vi.stubGlobal("getSelection", () =>
    opts.selectionNull === true
      ? null
      : {
          removeAllRanges: () => {
            removeAllCount += 1;
          },
          addRange: (range: unknown) => {
            addedRanges.push(range);
          },
        },
  );
  vi.stubGlobal("document", {
    title: "Coupon Clipper",
    documentElement: docRoot,
    getElementById: (id: string) => elements.byId.get(id) ?? null,
    querySelectorAll: (selector: string) => (selector === "[data-copy]" ? copyNodes : []),
    createRange: () => ({
      selectNodeContents: (node: MockElement) => {
        selectedNodes.push(node);
      },
    }),
  });

  await import("../site/install.ts");

  return {
    docRoot,
    say: elements.say,
    updateReady: elements.updateReady,
    updateNone: elements.updateNone,
    phone: elements.phone,
    shareEl: elements.shareEl,
    copyLink: elements.copyLink,
    chromeRadio: elements.chromeRadio,
    selectedNodes,
    addedRanges,
    removeAllCount: () => removeAllCount,
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const validPart = fc.integer({ min: 0, max: 65_535 });
const validTuple = fc.array(validPart, { minLength: 1, maxLength: 4 });
const formatTuple = (parts: readonly number[]): string => parts.join(".");
const versionRank = (parts: readonly number[]): bigint =>
  (BigInt(parts[0] ?? 0) << 48n) |
  (BigInt(parts[1] ?? 0) << 32n) |
  (BigInt(parts[2] ?? 0) << 16n) |
  BigInt(parts[3] ?? 0);
const expectedOrder = (a: readonly number[], b: readonly number[]): number => {
  const rankA = versionRank(a);
  const rankB = versionRank(b);
  return rankA < rankB ? -1 : rankA > rankB ? 1 : 0;
};

describe("site version parsing and update notice", () => {
  it("parses valid Chrome manifest versions and rejects invalid strings", () => {
    expect(parseVersion("0")).toEqual([0]);
    expect(parseVersion("1.0.0")).toEqual([1, 0, 0]);
    expect(parseVersion("65535.0.12.345")).toEqual([65_535, 0, 12, 345]);

    expect(parseVersion("")).toBeNull();
    expect(parseVersion("1.2.3.4.5")).toBeNull();
    expect(parseVersion("01.0.0")).toBeNull();
    expect(parseVersion("65536.0.0")).toBeNull();
    expect(parseVersion("-1.0.0")).toBeNull();
    expect(parseVersion("1.0.a")).toBeNull();
    expect(parseVersion("1..0")).toBeNull();

    expect(compareVersions([1, 0, 0], [1, 0])).toBe(0);
    expect(compareVersions([1, 0], [1, 0, 0])).toBe(0);
    expect(compareVersions([1, 0], [1, 0, 1])).toBe(-1);
    expect(compareVersions([1, 0, 1], [1, 0])).toBe(1);
    expect(compareVersions([1, 2], [1, 10])).toBe(-1);
    expect(compareVersions([1, 10], [1, 2])).toBe(1);
  });

  it("satisfies total ordering and zero-padding properties on arbitrary version tuples", () => {
    fc.assert(
      fc.property(validTuple, validTuple, validTuple, (a, b, c) => {
        const padded = a.length < 4 ? [...a, 0] : a;
        const ab = compareVersions(a, b);
        const oracle = expectedOrder(a, b);
        expect(parseVersion(formatTuple(a))).toEqual(a);
        expect(compareVersions(a, a)).toBe(0);
        expect(compareVersions(a, padded)).toBe(0);
        expect(compareVersions(padded, a)).toBe(0);
        expect(ab + compareVersions(b, a)).toBe(0);
        expect(ab).toBe(oracle);
        if (ab <= 0 && compareVersions(b, c) <= 0) {
          expect(compareVersions(a, c)).toBeLessThanOrEqual(0);
        }
        expect(resolveUpdateNotice(formatTuple(a), formatTuple(b))).toBe(
          oracle < 0 ? "update-ready" : "update-none",
        );
        expect(resolveUpdateNotice(formatTuple(a), formatTuple(padded))).toBe("update-none");
      }),
    );
  });

  it("rejects out-of-range, overlong, or leading-zero versions across arbitrary inputs", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 65_536, max: 999_999 }),
        fc.array(validPart, { minLength: 5, maxLength: 7 }),
        fc.integer({ min: 1, max: 999 }),
        (tooBig, tooLong, nonzero) => {
          expect(parseVersion(String(tooBig))).toBeNull();
          expect(parseVersion(formatTuple(tooLong))).toBeNull();
          expect(parseVersion(`0${String(nonzero)}`)).toBeNull();
          expect(resolveUpdateNotice(`0${String(nonzero)}`, "1.0.0")).toBeNull();
          expect(resolveUpdateNotice("1.0.0", String(tooBig))).toBeNull();
        },
      ),
    );
  });

  it("resolves update-ready, update-none, and null for boundary examples", () => {
    expect(resolveUpdateNotice(null, "1.0.0")).toBeNull();
    expect(resolveUpdateNotice("bad", "1.0.0")).toBeNull();
    expect(resolveUpdateNotice("1.0.0", "bad")).toBeNull();
    expect(resolveUpdateNotice("0.9.9", "1.0.0")).toBe("update-ready");
    expect(resolveUpdateNotice("1.0.0", "1.0.0")).toBe("update-none");
    expect(resolveUpdateNotice("1.0.1", "1.0.0")).toBe("update-none");
  });
});

describe("site/install.ts browser behavior", () => {
  it("shows update-ready or update-none based on ?have= and tolerates missing elements", async () => {
    const ready = await mountInstallPage({ search: "?have=0.9.0" });
    expect(ready.updateReady?.hidden).toBe(false);
    expect(ready.updateNone?.hidden).toBe(true);

    vi.resetModules();
    const current = await mountInstallPage({ search: "?have=1.0.0" });
    expect(current.updateReady?.hidden).toBe(true);
    expect(current.updateNone?.hidden).toBe(false);

    vi.resetModules();
    const missingLatest = await mountInstallPage({
      search: "?have=0.9.0",
      includeLatest: false,
    });
    expect(missingLatest.updateReady?.hidden).toBe(true);

    vi.resetModules();
    const nullLatest = await mountInstallPage({
      search: "?have=0.9.0",
      latestText: null,
    });
    expect(nullLatest.updateReady?.hidden).toBe(true);

    vi.resetModules();
    await expect(
      mountInstallPage({ search: "?have=0.9.0", includeNotices: false }),
    ).resolves.toBeDefined();
  });

  it.each([
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
    "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)",
    "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)",
  ])("enables phone layout with share and fallback for mobile UA %s", async (userAgent) => {
    const shared: Array<{ title: string; url: string }> = [];
    const withShare = await mountInstallPage({
      userAgent,
      share: async (data) => {
        shared.push(data);
        throw new Error("cancelled");
      },
    });
    expect(withShare.docRoot.dataset.device).toBe("phone");
    expect(withShare.phone?.hidden).toBe(false);
    expect(withShare.shareEl?.hidden).toBe(false);
    expect(withShare.copyLink?.hidden).toBe(true);
    withShare.shareEl?.click();
    await flush();
    expect(shared).toEqual([
      { title: "Coupon Clipper", url: "https://coupon-clipper.arunkris.workers.dev" },
    ]);

    vi.resetModules();
    const withoutShare = await mountInstallPage({ userAgent });
    expect(withoutShare.shareEl?.hidden).toBe(true);
    expect(withoutShare.copyLink?.hidden).toBe(false);

    vi.resetModules();
    const noShareEl = await mountInstallPage({
      userAgent,
      share: async () => undefined,
      includeShare: false,
      includePhone: false,
      includeCopyLink: false,
    });
    expect(noShareEl.docRoot.dataset.device).toBe("phone");
  });

  it("selects Chrome on desktop Chrome UA and keeps Edge on Edge or Safari UAs", async () => {
    const chrome = await mountInstallPage({
      userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/150.0.0.0 Safari/537.36",
    });
    expect(chrome.chromeRadio instanceof MockInput && chrome.chromeRadio.checked).toBe(true);

    vi.resetModules();
    const nonInputEl = new MockElement();
    const nonInputChrome = await mountInstallPage({
      userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/150.0.0.0 Safari/537.36",
      chromeControl: nonInputEl,
    });
    expect(nonInputChrome.docRoot.dataset.device).toBeUndefined();
    expect("checked" in nonInputEl).toBe(false);

    vi.resetModules();
    const edge = await mountInstallPage({
      userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0",
    });
    expect(edge.chromeRadio instanceof MockInput && edge.chromeRadio.checked).toBe(false);

    vi.resetModules();
    const safari = await mountInstallPage({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15",
    });
    expect(safari.chromeRadio instanceof MockInput && safari.chromeRadio.checked).toBe(false);
  });

  it("copies text via Clipboard API and falls back to selection on missing or rejected clipboard", async () => {
    const written: string[] = [];
    const copyBtn = new MockButton({ copy: "edge://extensions", select: "addr-edge" });
    copyBtn.textContent = "Copy";
    const emptyBtn = new MockButton({});
    const nonButton = new MockElement({ copy: "ignored" });
    const addrEdge = new MockElement();

    const ok = await mountInstallPage({
      clipboard: {
        writeText: async (text) => {
          written.push(text);
        },
      },
      copyNodes: [copyBtn, emptyBtn, nonButton],
      extraIds: { "addr-edge": addrEdge },
    });
    emptyBtn.click();
    nonButton.click();
    copyBtn.click();
    await flush();
    expect(written).toEqual(["edge://extensions"]);
    expect(copyBtn.textContent).toBe("Copied");
    expect(ok.say?.textContent).toBe("Copied edge://extensions");

    vi.resetModules();
    const noSayBtn = new MockButton({ copy: "chrome://extensions" });
    await mountInstallPage({
      includeSay: false,
      clipboard: { writeText: async () => undefined },
      copyNodes: [noSayBtn],
    });
    noSayBtn.click();
    await flush();
    expect(noSayBtn.textContent).toBe("Copied");

    vi.resetModules();
    const deniedBtn = new MockButton({ copy: "chrome://extensions", select: "addr-chrome" });
    deniedBtn.textContent = "Copy";
    const addrChrome = new MockElement();
    const denied = await mountInstallPage({
      clipboard: { writeText: async () => Promise.reject(new Error("denied")) },
      copyNodes: [deniedBtn],
      extraIds: { "addr-chrome": addrChrome },
    });
    deniedBtn.click();
    await flush();
    expect(deniedBtn.textContent).toBe("Copy");
    expect(denied.selectedNodes).toEqual([addrChrome]);
    expect(denied.removeAllCount()).toBe(1);
    expect(denied.addedRanges).toHaveLength(1);
    expect(denied.say?.textContent).toBe(
      "Copy didn't work. The text is selected so you can copy it yourself.",
    );

    vi.resetModules();
    const absentBtn = new MockButton({ copy: "edge://extensions", select: "addr-edge" });
    const noSelectBtn = new MockButton({ copy: "edge://extensions" });
    const missingTargetBtn = new MockButton({ copy: "edge://extensions", select: "missing-id" });
    const absent = await mountInstallPage({
      clipboard: null,
      copyNodes: [absentBtn, noSelectBtn, missingTargetBtn],
      extraIds: { "addr-edge": addrEdge },
    });
    absentBtn.click();
    expect(absent.selectedNodes).toEqual([addrEdge]);
    expect(absent.say?.textContent).toBe(
      "Copy didn't work. The text is selected so you can copy it yourself.",
    );
    noSelectBtn.click();
    missingTargetBtn.click();
    expect(absent.selectedNodes).toEqual([addrEdge]);

    vi.resetModules();
    const nullSelBtn = new MockButton({ copy: "edge://extensions", select: "addr-edge" });
    const nullSel = await mountInstallPage({
      clipboard: {},
      includeSay: false,
      selectionNull: true,
      copyNodes: [nullSelBtn],
      extraIds: { "addr-edge": addrEdge },
    });
    nullSelBtn.click();
    expect(nullSel.selectedNodes).toEqual([]);
  });
});

describe("install site copy rubric and wrangler config", () => {
  it("enforces copy rules and version parity across site/ and static/popup.html", () => {
    const manifest: unknown = JSON.parse(readFileSync("static/manifest.json", "utf8"));
    const version = at(manifest, "version");
    expect(typeof version).toBe("string");
    if (typeof version !== "string") {
      return;
    }

    const siteHtml = readFileSync("site/index.html", "utf8");
    const siteScript = readFileSync("site/install.ts", "utf8");
    const popupHtml = readFileSync("static/popup.html", "utf8");

    expect(siteHtml).toContain(`<span id="latest">${version}</span>`);
    expect(siteHtml).toContain('href="coupon-clipper.zip"');
    expect(siteHtml).toContain("15 to 20 seconds");
    expect(siteHtml).not.toMatch(/[\u2013\u2014]/);
    expect(siteScript).not.toMatch(/[\u2013\u2014]/);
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
});
