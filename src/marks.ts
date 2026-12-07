const KROGER = "https://www.kroger.com";
const SIGNIN = "/signin";
const MARK = /^cc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Place = "ready" | "waiting" | "signinLoaded" | "refused" | "unreadable";

export const isMark = (value: unknown): value is string =>
  typeof value === "string" && MARK.test(value);

export const newMark = () => `cc-${crypto.randomUUID()}`;

const landing = (mark: string) => `/savings/cl/coupons/#${mark}`;

export const signinUrl = (mark: string) =>
  `${KROGER}${SIGNIN}?redirectUrl=${encodeURIComponent(landing(mark))}`;

const onKroger = (url: string | undefined) => {
  const parsed = URL.parse(url ?? "");
  return parsed?.origin === KROGER ? parsed : null;
};

const landed = (url: URL) => `${url.pathname}${url.hash}`;

const heading = (url: URL) =>
  url.pathname === SIGNIN ? url.searchParams.get("redirectUrl") : landed(url);

export const carriesMark = (url: string | undefined, marks: readonly string[]) => {
  const parsed = onKroger(url);
  return parsed !== null && marks.some((mark) => heading(parsed) === landing(mark));
};

export const place = (url: string | undefined, complete: boolean, mark: string): Place => {
  const parsed = onKroger(url);
  if (parsed !== null && landed(parsed) === landing(mark)) {
    return "ready";
  }
  if (!complete) {
    return "waiting";
  }
  if (url === undefined) {
    return "unreadable";
  }
  if (parsed === null || parsed.pathname === "/connect-auth") {
    return "waiting";
  }
  return heading(parsed) === landing(mark) ? "signinLoaded" : "refused";
};
