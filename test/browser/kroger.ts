import type { Reply } from "../../src/kroger.ts";
import { at } from "../../src/shape.ts";
import { listReply } from "../kroger-replies.ts";
import { clipReply, json, preferences, recordedCoupons } from "../replies.ts";

export interface KrogerSetup {
  coupons: number;
  onCard: number;
  clipMs: number;
  listMs: number;
  pageMs: number | null;
  signedIn: boolean;
}

export interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

interface Hit {
  method: string;
  url: URL;
  at: number;
}

const KROGER = "www.kroger.com";
const CARD_LIMIT = 250;
const LOGIN = "login.kroger.com";
const COUPONS_PAGE =
  '<!doctype html><title>Coupons</title><main>Coupons</main><img src="/coupons.png" alt="">';
const LOGIN_PAGE = "<!doctype html><title>Sign In</title><form><input name=email></form>";

const page = (body: string): Answer => ({
  status: 200,
  headers: { "content-type": "text/html" },
  body,
});

const redirect = (location: string): Answer => ({ status: 302, headers: { location }, body: "" });

const answerOf = ({ status, contentType, retryAfter, body }: Reply): Answer => ({
  status,
  headers: {
    "content-type": contentType,
    ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
  },
  body,
});

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const createKroger = (setup: KrogerSetup) => {
  const coupons = Array.from({ length: setup.coupons }, (_, index) => ({
    ...recordedCoupons[index % recordedCoupons.length],
    id: String(9_000_000 + index),
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
  }));
  const card = new Set(coupons.slice(0, setup.onCard).map(({ id }) => id));
  const hits: Hit[] = [];
  const strangers: string[] = [];
  const clips = { open: 0, mostOpen: 0 };

  const listed = () => coupons.map((coupon) => ({ ...coupon, addedToCard: card.has(coupon.id) }));
  const cardTotal = () =>
    coupons.reduce((sum, { id, savings }) => sum + (card.has(id) ? Number(savings) : 0), 0);

  const list = async (url: URL) => {
    await sleep(setup.listMs);
    const size = Number(url.searchParams.get("page.size"));
    const offset = Number(url.searchParams.get("page.offset"));
    const all = listed();
    return answerOf(
      listReply(all.slice(offset, offset + size), offset + size < all.length, cardTotal()),
    );
  };

  const clip = async (postData: string | undefined) => {
    const id = at(JSON.parse(postData ?? "null"), "couponId");
    clips.open += 1;
    clips.mostOpen = Math.max(clips.mostOpen, clips.open);
    await sleep(setup.clipMs);
    clips.open -= 1;
    if (typeof id !== "string") {
      return answerOf(clipReply("notAvailable"));
    }
    if (!card.has(id) && card.size >= CARD_LIMIT) {
      return answerOf(clipReply("cardFull"));
    }
    card.add(id);
    return answerOf(clipReply("success"));
  };

  const picture = async (): Promise<Answer> => {
    await (setup.pageMs === null ? new Promise<never>(() => undefined) : sleep(setup.pageMs));
    return { status: 200, headers: { "content-type": "image/png" }, body: "" };
  };

  const onKroger = (url: URL, method: string, postData: string | undefined) => {
    switch (url.pathname) {
      case "/signin":
        return redirect(
          setup.signedIn
            ? (url.searchParams.get("redirectUrl") ?? "/")
            : `https://${LOGIN}/authorize`,
        );
      case "/savings/cl/coupons/":
        return page(COUPONS_PAGE);
      case "/coupons.png":
        return picture();
      case "/atlas/v1/modality/preferences":
        return answerOf(json(200, preferences));
      case "/atlas/v1/savings-coupons/v2/coupons":
        return list(url);
      case "/atlas/v1/savings-coupons/v1/clip-unclip":
        return method === "POST" ? clip(postData) : answerOf(json(405, {}));
      default:
        return { status: 404, headers: {}, body: "" };
    }
  };

  const answer = async (
    address: string,
    method: string,
    postData: string | undefined,
  ): Promise<Answer | null> => {
    const url = new URL(address);
    if (url.host === LOGIN && !setup.signedIn) {
      return page(LOGIN_PAGE);
    }
    if (url.host !== KROGER) {
      strangers.push(address);
      return null;
    }
    hits.push({ method, url, at: performance.now() });
    return onKroger(url, method, postData);
  };

  return { answer, hits, strangers, clips, card, listed };
};

export type Kroger = ReturnType<typeof createKroger>;
