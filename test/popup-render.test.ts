import { describe, expect, it } from "vitest";
import {
  createPopupRenderer,
  type PopupDocument,
  type PopupElement,
  type PopupProgressElement,
} from "../src/popup-render.ts";
import type { PopupView } from "../src/view.ts";

class FakeElement implements PopupElement {
  hidden = false;
  disabled = false;
  href = "";
  textContent: string | null = "";
  readonly dataset: Record<string, string | undefined>;
  readonly styles = new Map<string, string>();
  readonly attrs = new Map<string, string>();
  focused = false;
  visible = true;
  readonly tag: string;

  constructor(tag: string, dataset: Record<string, string | undefined> = {}) {
    this.tag = tag;
    this.dataset = dataset;
  }

  readonly style = {
    setProperty: (name: string, value: string) => {
      this.styles.set(name, value);
    },
  };

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  focus() {
    this.focused = true;
  }

  matches(selector: string): boolean {
    return selector === ":disabled" && this.disabled;
  }

  checkVisibility(): boolean {
    return this.visible && !this.hidden;
  }
}

class FakeProgress implements PopupProgressElement {
  max = 0;
  value = 0;
  readonly attrs = new Map<string, string>();

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
}

const makeFakeDoc = (hasButton = true) => {
  const h1 = new FakeElement("h1");
  const actionBtn = new FakeElement("button", { disabledIf: "retryAt" });
  const slotElements = [
    new FakeElement("span", { slot: "n" }),
    new FakeElement("span", { slot: "t" }),
    new FakeElement("span", { slot: "left" }),
    new FakeElement("span", { slot: "eta" }),
    new FakeElement("span", { slot: "nCoupons" }),
    new FakeElement("span", { slot: "clippedLabel" }),
    new FakeElement("span", { slot: "cardTotal" }),
    new FakeElement("span", { slot: "dollars" }),
    new FakeElement("span", { slot: "cents" }),
    new FakeElement("span", { slot: "boostCoupons" }),
    new FakeElement("span", { slot: "when" }),
    new FakeElement("span", { slot: "retryAt" }),
    new FakeElement("span", { slot: "again" }),
    new FakeElement("span", { slot: "version" }),
    new FakeElement("span", { slot: "updateUrl" }),
    new FakeElement("span", { slot: "cause" }),
    new FakeElement("span", { slot: "fix" }),
    new FakeElement("span", { slot: "announce" }),
    new FakeElement("span", { slot: "unknownSlot" }),
  ];
  const stopBtn = new FakeElement("button", { action: "stop" });
  const ifEl = new FakeElement("p", { if: "eta" });
  const unlessEl = new FakeElement("p", { unless: "n" });
  const hrefEl = new FakeElement("a", { href: "updateUrl" });
  const missingHrefEl = new FakeElement("a", {});
  const cutEl = new FakeElement("div");
  const progress = new FakeProgress();
  const elements = [
    h1,
    actionBtn,
    stopBtn,
    ...slotElements,
    ifEl,
    unlessEl,
    hrefEl,
    missingHrefEl,
    cutEl,
  ];
  let active: FakeElement | null = null;
  let replaceCount = 0;
  let missingTemplate = false;
  let hasH1 = true;
  let statusWrites = 0;
  let statusText: string | null = "";
  const cloneDeepArgs: boolean[] = [];

  const status = {
    get textContent(): string | null {
      return statusText;
    },
    set textContent(value: string | null) {
      statusWrites += 1;
      statusText = value;
    },
  };

  const usable = (el: FakeElement, enabled = true): FakeElement | null =>
    enabled && !el.disabled && !el.hidden ? el : null;

  const queryOne = (selector: string): FakeElement | null => {
    const map = new Map<string, () => FakeElement | null>([
      ["h1", () => (hasH1 ? h1 : null)],
      [".actions .btn:not(:disabled, [hidden])", () => usable(actionBtn, hasButton)],
      ['[data-action="stop"]:not(:disabled, [hidden])', () => usable(stopBtn)],
      ['[data-action="start"]:not(:disabled, [hidden])', () => usable(actionBtn)],
      ['[data-action="allow"]:not(:disabled, [hidden])', () => (hasButton ? actionBtn : null)],
    ]);
    return map.get(selector)?.() ?? null;
  };

  const doc: PopupDocument = {
    root: {
      contains: (target) => target instanceof FakeElement && elements.includes(target),
      replaceChildren: () => {
        replaceCount += 1;
      },
      querySelector: queryOne,
      querySelectorAll: (selector) => {
        if (selector === "[data-if]") {
          return [ifEl];
        }
        if (selector === "[data-unless]") {
          return [unlessEl];
        }
        if (selector === "[data-disabled-if]") {
          return [actionBtn];
        }
        if (selector === "[data-slot]") {
          return slotElements;
        }
        if (selector === "[data-href]") {
          return [hrefEl, missingHrefEl];
        }
        if (selector === ".cut:not([data-full])") {
          return [cutEl];
        }
        return [];
      },
      queryProgressAll: () => [progress],
    },
    status,
    activeElement: () => active,
    templateFor: () =>
      missingTemplate
        ? null
        : {
            content: {
              cloneNode: (deep: true) => {
                cloneDeepArgs.push(deep);
                return {};
              },
            },
          },
  };

  return {
    doc,
    h1,
    actionBtn,
    stopBtn,
    slotElements,
    ifEl,
    unlessEl,
    hrefEl,
    cutEl,
    progress,
    status,
    get replaceCount() {
      return replaceCount;
    },
    get statusWrites() {
      return statusWrites;
    },
    cloneDeepArgs,
    missingHrefEl,
    setActive: (el: FakeElement | null) => {
      active = el;
    },
    setMissingTemplate: (value: boolean) => {
      missingTemplate = value;
    },
    setHasH1: (value: boolean) => {
      hasH1 = value;
    },
  };
};

describe("createPopupRenderer", () => {
  it("fills all slots, visibility, disabled state, href, progress, --p clamp, and status deduping", () => {
    const f = makeFakeDoc();
    const renderer = createPopupRenderer(f.doc);

    const fullView: PopupView = {
      state: "running",
      slots: {
        n: "15",
        t: "10",
        left: "0",
        eta: "Almost done",
        nCoupons: "15 coupons",
        clippedLabel: "coupons clipped",
        cardTotal: "$12.34",
        dollars: "12",
        cents: "34",
        boostCoupons: "2 coupons",
        when: "today at 3:00 PM",
        retryAt: "today at 3:30 PM",
        again: "Clip the rest",
        version: "1.0.0",
        updateUrl: "https://coupon-clipper.arunkris.workers.dev/?have=1.0.0#update",
        cause: "Cause text",
        fix: "Fix text",
        announce: "Running announcement",
      },
      progress: { value: 15, max: 10 },
    };

    renderer.render(fullView);
    expect(f.replaceCount).toBe(1);
    expect(f.cloneDeepArgs).toEqual([true]);
    expect(f.statusWrites).toBe(1);
    expect(f.missingHrefEl.href).toBe("");
    expect(f.ifEl.hidden).toBe(false);
    expect(f.unlessEl.hidden).toBe(true);
    expect(f.actionBtn.disabled).toBe(true);
    expect(f.hrefEl.href).toBe("https://coupon-clipper.arunkris.workers.dev/?have=1.0.0#update");
    expect(f.progress.max).toBe(10);
    expect(f.progress.value).toBe(15);
    expect(f.progress.attrs.get("aria-valuetext")).toBe("15 of 10 clipped");
    expect(f.cutEl.styles.get("--p")).toBe("1");
    expect(f.status.textContent).toBe("Running announcement");
    expect(f.slotElements.map((e) => e.textContent)).toEqual([
      "15",
      "10",
      "0",
      "Almost done",
      "15 coupons",
      "coupons clipped",
      "$12.34",
      "12",
      "34",
      "2 coupons",
      "today at 3:00 PM",
      "today at 3:30 PM",
      "Clip the rest",
      "1.0.0",
      "https://coupon-clipper.arunkris.workers.dev/?have=1.0.0#update",
      "Cause text",
      "Fix text",
      "Running announcement",
      "",
    ]);

    renderer.render({
      state: "running",
      slots: { announce: "Running announcement" },
      progress: { value: 3, max: 6 },
    });
    expect(f.replaceCount).toBe(1);
    expect(f.statusWrites).toBe(1);
    expect(f.ifEl.hidden).toBe(true);
    expect(f.unlessEl.hidden).toBe(false);
    expect(f.actionBtn.disabled).toBe(false);
    expect(f.cutEl.styles.get("--p")).toBe("0.5");

    renderer.render({
      state: "running",
      slots: { announce: "Zero max" },
      progress: { value: 0, max: 0 },
    });
    expect(f.progress.max).toBe(6);
    expect(f.cutEl.styles.get("--p")).toBe("0");

    renderer.render({
      state: "ready",
      slots: { announce: "" },
      progress: null,
    });
    expect(f.replaceCount).toBe(2);
    expect(f.cutEl.styles.get("--p")).toBe("0");
    expect(f.status.textContent).toBe("");

    f.setMissingTemplate(true);
    renderer.render({ state: "offline", slots: { announce: "Offline" }, progress: null });
    expect(f.replaceCount).toBe(2);
  });

  it("rescues focus to h1 when focused control becomes disabled/hidden and focuses start cleanly", () => {
    const f = makeFakeDoc();
    const renderer = createPopupRenderer(f.doc);
    f.setActive(f.actionBtn);

    renderer.render({
      state: "refused",
      slots: { retryAt: "today at 4:00 PM", announce: "Paused" },
      progress: null,
    });
    expect(f.actionBtn.disabled).toBe(true);
    expect(f.h1.focused).toBe(true);

    f.h1.focused = false;
    renderer.render({
      state: "refused",
      slots: { announce: "Ready now" },
      progress: null,
    });
    expect(f.actionBtn.disabled).toBe(false);
    expect(f.h1.focused).toBe(false);

    f.actionBtn.visible = false;
    f.setHasH1(false);
    renderer.render({
      state: "refused",
      slots: { announce: "Hidden control" },
      progress: null,
    });
    expect(f.h1.focused).toBe(false);

    const fFocus = makeFakeDoc(true);
    const rFocus = createPopupRenderer(fFocus.doc);
    rFocus.focusStart();
    expect(fFocus.actionBtn.focused).toBe(true);

    const fNoBtn = makeFakeDoc(false);
    const rNoBtn = createPopupRenderer(fNoBtn.doc);
    rNoBtn.focusStart();
    expect(fNoBtn.h1.focused).toBe(true);

    const fSwap = makeFakeDoc();
    const rSwap = createPopupRenderer(fSwap.doc);
    fSwap.setActive(fSwap.stopBtn);
    fSwap.stopBtn.visible = false;
    rSwap.render({ state: "running", slots: { announce: "Clipping 10 coupons." }, progress: null });
    expect(fSwap.stopBtn.focused).toBe(true);
    expect(fSwap.h1.focused).toBe(false);

    fSwap.stopBtn.focused = false;
    fSwap.stopBtn.disabled = true;
    rSwap.render({ state: "stopping", slots: { announce: "Stopping." }, progress: null });
    expect(fSwap.stopBtn.focused).toBe(false);
    expect(fSwap.h1.focused).toBe(true);

    const fAllowAction = makeFakeDoc(true);
    const rAllowAction = createPopupRenderer(fAllowAction.doc);
    const allowPrev = new FakeElement("button", { action: "allow" });
    allowPrev.visible = false;
    fAllowAction.setActive(fAllowAction.actionBtn);
    fAllowAction.actionBtn.dataset.action = "allow";
    fAllowAction.actionBtn.visible = false;
    rAllowAction.render({ state: "needs-access", slots: { announce: "Allow" }, progress: null });
    expect(fAllowAction.actionBtn.focused).toBe(true);

    fAllowAction.actionBtn.focused = false;
    fAllowAction.actionBtn.dataset.action = "start";
    rAllowAction.render({ state: "ready", slots: { announce: "" }, progress: null });
    expect(fAllowAction.actionBtn.focused).toBe(true);

    const fOutside = makeFakeDoc();
    const rOutside = createPopupRenderer(fOutside.doc);
    fOutside.setActive(new FakeElement("button"));
    rOutside.render({ state: "ready", slots: { announce: "" }, progress: null });
    expect(fOutside.h1.focused).toBe(false);

    fNoBtn.setHasH1(false);
    rNoBtn.focusStart();
  });
});
