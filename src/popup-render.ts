import type { PopupView, ViewSlots } from "./view.ts";

export interface PopupElement {
  hidden: boolean | string;
  disabled?: boolean;
  href?: string;
  textContent: string | null;
  readonly dataset: Readonly<Record<string, string | undefined>>;
  readonly style: { setProperty(name: string, value: string): void };
  setAttribute(name: string, value: string): void;
  focus(): void;
  matches(selector: string): boolean;
  checkVisibility(): boolean;
}

export interface PopupProgressElement {
  max: number;
  value: number;
  setAttribute(name: string, value: string): void;
}

export interface PopupTemplate<TFragment = unknown> {
  readonly content: { cloneNode(deep: true): TFragment };
}

interface PopupRoot<TFragment = unknown> {
  contains(target: unknown): boolean;
  replaceChildren(node: TFragment): void;
  querySelector(selector: string): PopupElement | null;
  querySelectorAll(selector: string): Iterable<PopupElement>;
  queryProgressAll(): Iterable<PopupProgressElement>;
}

export interface PopupDocument<TFragment = unknown> {
  readonly root: PopupRoot<TFragment>;
  readonly status: { textContent: string | null };
  readonly activeElement: () => PopupElement | null;
  readonly templateFor: (state: string) => PopupTemplate<TFragment> | null;
}

export interface PopupRenderer {
  readonly render: (shown: PopupView) => void;
  readonly focusStart: () => void;
}

const slotOf = (slots: ViewSlots, name: string | undefined): string | undefined => {
  if (name === undefined) {
    return undefined;
  }
  switch (name) {
    case "n":
      return slots.n;
    case "t":
      return slots.t;
    case "left":
      return slots.left;
    case "eta":
      return slots.eta;
    case "nCoupons":
      return slots.nCoupons;
    case "clippedLabel":
      return slots.clippedLabel;
    case "cardTotal":
      return slots.cardTotal;
    case "dollars":
      return slots.dollars;
    case "cents":
      return slots.cents;
    case "boostCoupons":
      return slots.boostCoupons;
    case "when":
      return slots.when;
    case "retryAt":
      return slots.retryAt;
    case "again":
      return slots.again;
    case "version":
      return slots.version;
    case "updateUrl":
      return slots.updateUrl;
    case "cause":
      return slots.cause;
    case "fix":
      return slots.fix;
    case "announce":
      return slots.announce;
    default:
      return undefined;
  }
};

const fillView = (root: PopupRoot, shown: PopupView) => {
  for (const element of root.querySelectorAll("[data-if]")) {
    element.hidden = slotOf(shown.slots, element.dataset.if) === undefined;
  }
  for (const element of root.querySelectorAll("[data-unless]")) {
    element.hidden = slotOf(shown.slots, element.dataset.unless) !== undefined;
  }
  for (const element of root.querySelectorAll("[data-disabled-if]")) {
    element.disabled = slotOf(shown.slots, element.dataset.disabledIf) !== undefined;
  }
  for (const element of root.querySelectorAll("[data-slot]")) {
    element.textContent = slotOf(shown.slots, element.dataset.slot) ?? "";
  }
  for (const element of root.querySelectorAll("[data-href]")) {
    const href = slotOf(shown.slots, element.dataset.href);
    if (href !== undefined) {
      element.href = href;
    }
  }
  for (const progress of root.queryProgressAll()) {
    if (shown.progress !== null && shown.progress.max > 0) {
      progress.max = shown.progress.max;
      progress.value = shown.progress.value;
      progress.setAttribute(
        "aria-valuetext",
        `${String(shown.progress.value)} of ${String(shown.progress.max)} clipped`,
      );
    }
  }
  const ratio =
    shown.progress !== null && shown.progress.max > 0
      ? Math.min(shown.progress.value / shown.progress.max, 1)
      : 0;
  for (const cut of root.querySelectorAll(".cut:not([data-full])")) {
    cut.style.setProperty("--p", String(ratio));
  }
};

export const createPopupRenderer = <TFragment>(doc: PopupDocument<TFragment>): PopupRenderer => {
  let shownState = "";

  const focusIsUsable = (): boolean => {
    const active = doc.activeElement();
    return (
      active !== null &&
      doc.root.contains(active) &&
      !active.matches(":disabled") &&
      active.checkVisibility()
    );
  };

  const render = (shown: PopupView) => {
    const hadFocus = doc.root.contains(doc.activeElement());
    if (shown.state !== shownState) {
      const template = doc.templateFor(shown.state);
      if (template !== null) {
        doc.root.replaceChildren(template.content.cloneNode(true));
        shownState = shown.state;
      }
    }
    fillView(doc.root, shown);
    if (doc.status.textContent !== shown.slots.announce) {
      doc.status.textContent = shown.slots.announce;
    }
    if (hadFocus && !focusIsUsable()) {
      doc.root.querySelector("h1")?.focus();
    }
  };

  const focusStart = () => {
    const target =
      doc.root.querySelector(".actions .btn:not(:disabled, [hidden])") ??
      doc.root.querySelector("h1");
    target?.focus();
  };

  return { render, focusStart };
};
