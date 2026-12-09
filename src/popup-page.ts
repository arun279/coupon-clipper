import { isWindowId } from "./messages.ts";
import { createPopupController } from "./popup.ts";
import {
  createPopupRenderer,
  type PopupDocument,
  type PopupElement,
  type PopupTemplate,
} from "./popup-render.ts";
import { at } from "./shape.ts";
import { STORAGE_KEY } from "./state.ts";

const KROGER_ORIGIN = "https://www.kroger.com/*";

const requireElement = (id: string): HTMLElement => {
  const found = document.getElementById(id);
  if (found === null) {
    throw new Error(`Missing required popup element #${id}`);
  }
  return found;
};

const toPopupElement = (el: Element | null): PopupElement | null =>
  el instanceof HTMLElement ? el : null;

const createBrowserDocument = (
  rootNode: HTMLElement,
  statusNode: HTMLElement,
): PopupDocument<Node> => ({
  root: {
    contains: (target) => target instanceof Node && rootNode.contains(target),
    replaceChildren: (node) => {
      rootNode.replaceChildren(node);
    },
    querySelector: (selector) => toPopupElement(rootNode.querySelector(selector)),
    querySelectorAll: (selector) => {
      const list: PopupElement[] = [];
      for (const node of rootNode.querySelectorAll(selector)) {
        if (node instanceof HTMLElement) {
          list.push(node);
        }
      }
      return list;
    },
    queryProgressAll: () => rootNode.querySelectorAll("progress"),
  },
  status: statusNode,
  activeElement: () => toPopupElement(document.activeElement),
  templateFor: (state): PopupTemplate<Node> | null => {
    const found = document.getElementById(`state-${state}`);
    return found instanceof HTMLTemplateElement ? found : null;
  },
});

const rootEl = requireElement("view");
const statusEl = requireElement("status");
const renderer = createPopupRenderer(createBrowserDocument(rootEl, statusEl));

const controller = createPopupController({
  now: () => Date.now(),
  version: chrome.runtime.getManifest().version,
  isOnline: () => navigator.onLine,
  hasHostAccess: () => chrome.permissions.contains({ origins: [KROGER_ORIGIN] }),
  requestHostAccess: () => chrome.permissions.request({ origins: [KROGER_ORIGIN] }),
  readStored: async () => at(await chrome.storage.local.get(STORAGE_KEY), STORAGE_KEY),
  getWindowId: async () => {
    const current = await chrome.windows.getCurrent();
    return isWindowId(current.id) ? current.id : undefined;
  },
  sendMessage: (message) => chrome.runtime.sendMessage(message),
  onStorageChanged: (listener) => {
    const handler = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName === "local" && Object.hasOwn(changes, STORAGE_KEY)) {
        listener(at(changes, STORAGE_KEY, "newValue"));
      }
    };
    chrome.storage.onChanged.addListener(handler);
    return () => chrome.storage.onChanged.removeListener(handler);
  },
  scheduleTimeout: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  render: renderer.render,
  focusStart: renderer.focusStart,
});

rootEl.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
  if (!(target instanceof HTMLElement)) {
    return;
  }
  const action = target.dataset.action;
  if (action === "start") {
    void controller.start();
  } else if (action === "stop") {
    void controller.stop();
  } else if (action === "allow") {
    void controller.allow();
  }
});

window.addEventListener("pagehide", () => {
  controller.dispose();
});

void controller.init();
