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

const isPhone = (): boolean => /Android|iPhone|iPad|iPod/.test(navigator.userAgent);

const isChrome = (): boolean =>
  /Chrome\//.test(navigator.userAgent) && !/Edg\//.test(navigator.userAgent);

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

const fallbackCopy = (button: HTMLButtonElement) => {
  if (button.dataset.select !== undefined) {
    selectText(button.dataset.select);
  }
  if (say !== null) {
    say.textContent = "Copy didn't work. The text is selected so you can copy it yourself.";
  }
};

const readClipboard = (): Partial<Clipboard> | undefined => navigator.clipboard;

const copyFromButton = (button: HTMLButtonElement) => {
  const text = button.dataset.copy;
  if (text === undefined) {
    return;
  }
  const clipboard = readClipboard();
  if (typeof clipboard?.writeText !== "function") {
    fallbackCopy(button);
    return;
  }
  clipboard.writeText(text).then(
    () => {
      if (say !== null) {
        say.textContent = `Copied ${text}`;
      }
      button.textContent = "Copied";
    },
    () => {
      fallbackCopy(button);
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
