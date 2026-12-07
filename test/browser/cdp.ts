import { at } from "../../src/shape.ts";

export interface CdpEvent {
  method: string;
  params: unknown;
  sessionId: string | undefined;
}

type Listener = (event: CdpEvent) => void;

export type Cdp = Awaited<ReturnType<typeof connectCdp>>;

export const connectCdp = async (url: string) => {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let last = 0;
  const waiting = new Map<number, PromiseWithResolvers<unknown>>();
  const listeners = new Set<Listener>();

  socket.addEventListener("message", ({ data }) => {
    const message: unknown = JSON.parse(String(data));
    const id = at(message, "id");
    const method = at(message, "method");
    if (typeof id === "number") {
      const error = at(message, "error", "message");
      const reply = waiting.get(id);
      waiting.delete(id);
      if (typeof error === "string") {
        reply?.reject(new Error(error));
      } else {
        reply?.resolve(at(message, "result"));
      }
    } else if (typeof method === "string") {
      const sessionId = at(message, "sessionId");
      const event = {
        method,
        params: at(message, "params"),
        sessionId: typeof sessionId === "string" ? sessionId : undefined,
      };
      for (const listener of listeners) {
        listener(event);
      }
    }
  });

  const send = (method: string, params: object = {}, sessionId?: string): Promise<unknown> => {
    last += 1;
    const reply = Promise.withResolvers<unknown>();
    waiting.set(last, reply);
    socket.send(JSON.stringify({ id: last, method, params, sessionId }));
    return reply.promise;
  };

  const on = (listener: Listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const close = () => {
    for (const reply of waiting.values()) {
      reply.reject(new Error("closed"));
    }
    socket.close();
  };

  return { send, on, close };
};
