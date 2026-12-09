import { at } from "../src/shape.ts";
import { resolveUpdateNotice } from "./version.ts";

const say = document.getElementById("say");

const showUpdateNotice = () => {
  const latestEl = document.getElementById("latest");
  const noticeId = resolveUpdateNotice(
    new URLSearchParams(location.search).get("have"),
    latestEl?.textContent ?? "",
  );
  if (noticeId !== null) {
    const notice = document.getElementById(noticeId);
    if (notice !== null) {
      notice.hidden = false;
    }
  }
};

const isPhone = (): boolean => {
  const mobile = at(navigator, "userAgentData", "mobile");
  if (typeof mobile === "boolean") {
    return mobile;
  }
  return /Android|iPhone|iPad|iPod/.test(navigator.userAgent);
};

const isChrome = (): boolean => {
  const brands = at(navigator, "userAgentData", "brands");
  if (Array.isArray(brands)) {
    return brands.some((entry) => at(entry, "brand") === "Google Chrome");
  }
  return /Chrome\//.test(navigator.userAgent) && !/Edg\//.test(navigator.userAgent);
};

const selectText = (id: string) => {
  const target = document.getElementById(id);
  const selection = getSelection();
  if (target === null || selection === null) {
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(target);
  selection.removeAllRanges();
  selection.addRange(range);
};

const copyFromButton = (button: HTMLButtonElement) => {
  const text = button.dataset.copy;
  if (text === undefined) {
    return;
  }
  navigator.clipboard.writeText(text).then(
    () => {
      if (say !== null) {
        say.textContent = `Copied ${text}`;
      }
      button.textContent = "Copied";
    },
    () => {
      if (button.dataset.select !== undefined) {
        selectText(button.dataset.select);
      }
      if (say !== null) {
        say.textContent = "Copy didn't work. The text is selected so you can copy it yourself.";
      }
    },
  );
};

const wireDeviceLayout = () => {
  if (isPhone()) {
    document.documentElement.dataset.device = "phone";
    const phone = document.getElementById("phone");
    if (phone !== null) {
      phone.hidden = false;
    }
    const share = document.getElementById("share");
    if (typeof navigator.share === "function" && share !== null) {
      share.hidden = false;
      share.addEventListener("click", () => {
        navigator.share({ title: document.title, url: location.origin }).catch(() => undefined);
      });
    } else {
      const copyLink = document.getElementById("copy-link");
      if (copyLink !== null) {
        copyLink.hidden = false;
      }
    }
    return;
  }
  if (isChrome()) {
    const chromeRadio = document.getElementById("b-chrome");
    if (chromeRadio instanceof HTMLInputElement) {
      chromeRadio.checked = true;
    }
  }
};

showUpdateNotice();
wireDeviceLayout();

for (const node of document.querySelectorAll("[data-copy]")) {
  if (node instanceof HTMLButtonElement) {
    node.addEventListener("click", () => copyFromButton(node));
  }
}
