import { createPopup, isPress } from "./popup.ts";
import type { Slots, View } from "./view.ts";

const root = document.getElementById("view");
const status = document.getElementById("status");
let shown = "";

const has = (slots: Slots, name: string | undefined) =>
  name !== undefined && (slots[name] ?? "") !== "";

const showProgress = (main: HTMLElement, slots: Slots) => {
  const done = Number((slots.n ?? "0").replaceAll(",", ""));
  const total = Number((slots.t ?? "0").replaceAll(",", ""));
  for (const progress of main.querySelectorAll("progress")) {
    if (total > 0) {
      progress.max = total;
      progress.value = done;
      progress.setAttribute("aria-valuetext", `${slots.n ?? ""} of ${slots.t ?? ""} clipped`);
    }
  }
  for (const cut of main.querySelectorAll<HTMLElement>(".cut:not([data-full])")) {
    cut.style.setProperty("--p", String(total > 0 ? Math.min(done / total, 1) : 0));
  }
};

const fill = (main: HTMLElement, slots: Slots) => {
  for (const element of main.querySelectorAll<HTMLElement>("[data-if]")) {
    element.hidden = !has(slots, element.dataset.if);
  }
  for (const element of main.querySelectorAll<HTMLElement>("[data-unless]")) {
    element.hidden = has(slots, element.dataset.unless);
  }
  for (const element of main.querySelectorAll<HTMLButtonElement>("button[data-disabled-if]")) {
    element.disabled = has(slots, element.dataset.disabledIf);
  }
  for (const element of main.querySelectorAll<HTMLElement>("[data-slot]")) {
    element.textContent = slots[element.dataset.slot ?? ""] ?? "";
  }
  for (const element of main.querySelectorAll<HTMLAnchorElement>("a[data-href]")) {
    element.href = slots[element.dataset.href ?? ""] ?? "";
  }
  showProgress(main, slots);
};

const focusable = (main: HTMLElement) => {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    main.contains(active) &&
    !active.matches(":disabled") &&
    active.checkVisibility()
  );
};

const show = ({ name, slots }: View) => {
  const template = document.getElementById(`state-${name}`);
  if (!(root instanceof HTMLElement && status && template instanceof HTMLTemplateElement)) {
    return;
  }
  const hadFocus = root.contains(document.activeElement);
  const first = shown === "";
  if (name !== shown) {
    root.replaceChildren(template.content.cloneNode(true));
    shown = name;
  }
  fill(root, slots);
  const announce = slots.announce ?? "";
  if (status.textContent !== announce) {
    status.textContent = announce;
  }
  const target = first
    ? root.querySelector<HTMLElement>(".actions .btn:not(:disabled, [hidden])")
    : null;
  if (target !== null) {
    target.focus();
  } else if (first || (hadFocus && !focusable(root))) {
    root.querySelector("h1")?.focus();
  }
};

const popup = createPopup(chrome, {
  now: Date.now,
  online: () => navigator.onLine,
  wait: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  show,
});

root?.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
  const action = target instanceof HTMLElement ? target.dataset.action : undefined;
  if (isPress(action)) {
    popup.press(action).catch(reportError);
  }
});

popup.open().catch(reportError);
