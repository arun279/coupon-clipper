import { afterEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEY } from "../src/state.ts";

const flush = async () => {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
};

class MockNode {}

class MockElement extends MockNode {
  closestTarget: MockElement | null = null;
  readonly closestSelectors: string[] = [];
  closest(selector: string): MockElement | null {
    this.closestSelectors.push(selector);
    return this.closestTarget;
  }
}

class MockHTMLElement extends MockElement {
  readonly listeners = new Map<string, Array<(event: { target: unknown }) => void>>();
  readonly children: MockNode[] = [];
  readonly styles = new Map<string, string>();
  readonly dataset: Record<string, string | undefined>;
  focused = false;
  hidden = false;
  textContent: string | null = "";
  readonly style = {
    setProperty: (name: string, value: string) => {
      this.styles.set(name, value);
    },
  };

  constructor(dataset: Record<string, string | undefined> = {}) {
    super();
    this.dataset = dataset;
  }

  contains(target: unknown): boolean {
    return target instanceof MockNode && (target === this || this.children.includes(target));
  }

  readonly extraNodes: MockNode[] = [];
  readonly queryAllSelectors: string[] = [];
  replaceCalls = 0;

  replaceChildren(...nodes: MockNode[]) {
    this.replaceCalls += 1;
    this.children.splice(0, this.children.length, ...nodes, ...this.extraNodes);
  }

  querySelector(selector: string): MockElement | null {
    if (selector.includes(".btn")) {
      return null;
    }
    return this.children.find((c): c is MockHTMLElement => c instanceof MockHTMLElement) ?? null;
  }

  querySelectorAll(selector: string): MockNode[] {
    this.queryAllSelectors.push(selector);
    return this.children;
  }

  setAttribute(_name: string, _value: string) {}

  focus() {
    this.focused = true;
  }

  matches(selector: string): boolean {
    return selector === ":disabled" && this.forceDisabled;
  }
  forceDisabled = false;

  checkVisibility(): boolean {
    return !this.hidden;
  }

  addEventListener(type: string, fn: (event: { target: unknown }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchClick(target: unknown) {
    for (const fn of this.listeners.get("click") ?? []) {
      fn({ target });
    }
  }
}

class MockHTMLTemplateElement extends MockHTMLElement {
  readonly clonedNode: MockNode;
  readonly content: { cloneNode: () => MockNode };

  constructor(clonedNode: MockNode) {
    super();
    this.clonedNode = clonedNode;
    this.content = { cloneNode: () => this.clonedNode };
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const stubDomClasses = () => {
  vi.stubGlobal("Node", MockNode);
  vi.stubGlobal("Element", MockElement);
  vi.stubGlobal("HTMLElement", MockHTMLElement);
  vi.stubGlobal("HTMLTemplateElement", MockHTMLTemplateElement);
};

describe("popup-page.ts DOM and Chrome wiring", () => {
  it("throws a clear error when required DOM roots #view or #status are missing", async () => {
    stubDomClasses();
    vi.stubGlobal("document", {
      getElementById: () => null,
      activeElement: null,
    });
    await expect(import("../src/popup-page.ts")).rejects.toThrow(
      "Missing required popup element #view",
    );
  });

  it("mounts renderer, wires clicks (start/stop/allow), storage.onChanged, windows.getCurrent, and pagehide dispose", async () => {
    stubDomClasses();
    const rootEl = new MockHTMLElement();
    const statusEl = new MockHTMLElement();
    const h1 = new MockHTMLElement();
    const nonHtmlChild = new MockNode();
    rootEl.extraNodes.push(nonHtmlChild);
    rootEl.children.push(h1, nonHtmlChild);

    const readyTemplate = new MockHTMLTemplateElement(h1);
    const badTemplate = new MockHTMLElement();

    const storageListeners: Array<
      (changes: Record<string, { newValue?: unknown }>, area: string) => void
    > = [];
    let storageRemoved = false;
    const pagehideListeners: Array<() => void> = [];
    const containsArgs: unknown[] = [];
    const requestArgs: unknown[] = [];
    const requestedIds: string[] = [];
    let currentWindowId: number | undefined = 5;
    let clearedTimers = 0;
    const sentMessages: unknown[] = [];
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-08T15:00:00Z"));
    const slotNode = new MockHTMLElement({ slot: "when" });
    rootEl.extraNodes.push(slotNode);
    const activeDoc: { activeElement: MockHTMLElement | null } = { activeElement: h1 };

    vi.stubGlobal("document", {
      getElementById: (id: string) => {
        requestedIds.push(id);
        if (id === "view") {
          return rootEl;
        }
        if (id === "status") {
          return statusEl;
        }
        if (
          id === "state-ready" ||
          id === "state-checking" ||
          id === "state-stopping" ||
          id === "state-done"
        ) {
          return readyTemplate;
        }
        if (id === "state-error") {
          return badTemplate;
        }
        return null;
      },
      get activeElement() {
        return activeDoc.activeElement;
      },
    });

    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: () => void) => {
        if (type === "pagehide") {
          pagehideListeners.push(fn);
        }
      },
    });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("setTimeout", () => 99);
    vi.stubGlobal("clearTimeout", () => {
      clearedTimers += 1;
    });

    vi.stubGlobal("chrome", {
      runtime: {
        getManifest: () => ({ version: "1.0.0" }),
        sendMessage: async (message: unknown) => {
          sentMessages.push(message);
          return { state: undefined, started: true, ok: true };
        },
      },
      permissions: {
        contains: async (arg: unknown) => {
          containsArgs.push(arg);
          return true;
        },
        request: async (arg: unknown) => {
          requestArgs.push(arg);
          return true;
        },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: undefined }),
        },
        onChanged: {
          addListener: (
            fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void,
          ) => {
            storageListeners.push(fn);
          },
          removeListener: () => {
            storageRemoved = true;
            storageListeners.length = 0;
          },
        },
      },
      windows: {
        getCurrent: async () => ({ id: currentWindowId }),
      },
    });

    await import("../src/popup-page.ts");
    await flush();

    expect(sentMessages).toEqual([{ type: "hello" }]);
    expect(h1.focused).toBe(true);
    expect(rootEl.replaceCalls).toBe(1);
    expect(requestedIds).toContain("state-ready");
    expect(rootEl.queryAllSelectors).toContain("progress");
    expect(containsArgs).toEqual([{ origins: ["https://www.kroger.com/*"] }]);
    expect(clearedTimers).toBeGreaterThanOrEqual(1);

    const doneState = {
      schema: 1,
      run: null,
      last: {
        outcome: "done",
        endedAt: Date.parse("2026-12-08T14:59:00Z"),
        total: 2,
        done: 2,
        clipped: 2,
        cardTotal: null,
        boostSkipped: 0,
        retryAt: null,
        seen: true,
      },
      sweep: [],
      resweep: [],
    };
    const storageListener = storageListeners[0];
    expect(storageListener).toBeDefined();
    storageListener?.({ other: { newValue: doneState } }, "local");
    expect(statusEl.textContent).toBe("");
    storageListener?.({ [STORAGE_KEY]: { newValue: doneState } }, "sync");
    expect(statusEl.textContent).toBe("");
    h1.focused = false;
    activeDoc.activeElement = null;
    storageListener?.({ [STORAGE_KEY]: { newValue: doneState } }, "local");
    expect(statusEl.textContent).toBe("Done. 2 coupons clipped.");
    expect(slotNode.textContent).toMatch(/^today at /);
    expect(h1.focused).toBe(false);
    expect(nowSpy).toHaveBeenCalled();

    activeDoc.activeElement = h1;
    h1.forceDisabled = true;
    storageListener?.(
      { [STORAGE_KEY]: { newValue: { schema: 1, run: null, last: null, sweep: [], resweep: [] } } },
      "local",
    );
    expect(h1.focused).toBe(true);
    h1.forceDisabled = false;

    rootEl.dispatchClick("not-an-element");
    const nonAction = new MockElement();
    nonAction.closestTarget = null;
    rootEl.dispatchClick(nonAction);
    expect(nonAction.closestSelectors).toEqual(["[data-action]"]);

    const startBtn = new MockHTMLElement({ action: "start" });
    startBtn.closestTarget = startBtn;
    rootEl.dispatchClick(startBtn);
    await flush();
    expect(sentMessages).toContainEqual({ type: "clip", windowId: 5 });

    currentWindowId = -1;
    rootEl.dispatchClick(startBtn);
    await flush();
    expect(statusEl.textContent).toBe("Coupon Clipper didn't respond. Close this and try again.");

    const stopBtn = new MockHTMLElement({ action: "stop" });
    stopBtn.closestTarget = stopBtn;
    rootEl.dispatchClick(stopBtn);
    await flush();
    expect(sentMessages).toContainEqual({ type: "stop" });

    const allowBtn = new MockHTMLElement({ action: "allow" });
    allowBtn.closestTarget = allowBtn;
    rootEl.dispatchClick(allowBtn);
    await flush();
    expect(requestArgs).toEqual([{ origins: ["https://www.kroger.com/*"] }]);

    const unknownBtn = new MockHTMLElement({ action: "other" });
    unknownBtn.closestTarget = unknownBtn;
    rootEl.dispatchClick(unknownBtn);

    const pagehideListener = pagehideListeners[0];
    expect(pagehideListener).toBeDefined();
    pagehideListener?.();
    expect(storageRemoved).toBe(true);
    nowSpy.mockRestore();
  });
});
