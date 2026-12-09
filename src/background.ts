import { newMark } from "./marks.ts";
import { parseMessage } from "./messages.ts";
import { createWorker } from "./worker.ts";

const popupUrl = chrome.runtime.getURL("popup.html");

void chrome.storage.local
  .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
  .catch(() => undefined);

const controller = createWorker({
  popupUrl,
  now: () => Date.now(),
  monotonicNow: () => performance.now(),
  newMark: () => newMark(() => crypto.randomUUID()),
  isOnline: () => navigator.onLine,
  scheduleTimeout: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  browser: {
    scripting: chrome.scripting,
    storage: chrome.storage,
    alarms: chrome.alarms,
    tabs: chrome.tabs,
    permissions: chrome.permissions,
    action: chrome.action,
  },
});

chrome.runtime.onInstalled.addListener(() => {
  void controller.startup();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void controller.onAlarm(alarm.name);
});

chrome.runtime.onMessage.addListener((payload, sender, sendResponse) => {
  if (sender.url !== popupUrl || parseMessage(payload) === undefined) {
    return false;
  }
  void controller.onMessage(payload, sender.url).then((reply) => {
    sendResponse(reply);
  });
  return true;
});
