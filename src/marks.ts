const KROGER = "https://www.kroger.com";
const COUPONS = "/savings/cl/coupons/";
const MARK = /^cc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type Place = "ready" | "waiting" | "refused" | "unreadable";

export const isMark = (value: unknown): value is string =>
  typeof value === "string" && MARK.test(value);

export const newMark = () => `cc-${crypto.randomUUID()}`;

export const signinUrl = (mark: string) =>
  `${KROGER}/signin?redirectUrl=${encodeURIComponent(`${COUPONS}#${mark}`)}`;

const markOf = (url: URL) => {
  if (url.pathname === COUPONS) {
    return url.hash.slice(1);
  }
  const target = url.pathname === "/signin" ? url.searchParams.get("redirectUrl") : null;
  return target?.startsWith(`${COUPONS}#`) === true ? target.slice(COUPONS.length + 1) : "";
};

const onKroger = (url: string | undefined) => {
  const parsed = URL.parse(url ?? "");
  return parsed?.origin === KROGER ? parsed : null;
};

export const carriesMark = (url: string | undefined, marks: readonly string[]) => {
  const parsed = onKroger(url);
  return parsed !== null && marks.includes(markOf(parsed));
};

export const place = (url: string | undefined, complete: boolean, mark: string): Place => {
  const parsed = onKroger(url);
  if (parsed?.pathname === COUPONS && parsed.hash === `#${mark}`) {
    return "ready";
  }
  if (!complete) {
    return "waiting";
  }
  if (url === undefined) {
    return "unreadable";
  }
  return parsed === null || parsed.pathname === "/connect-auth" ? "waiting" : "refused";
};
