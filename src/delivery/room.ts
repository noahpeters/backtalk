import { check, type Context, type Env } from "../shared";

// Presence signals, never message data, are fanned out per participant. A
// reconnecting client always reconciles using durable history/inbox cursors.
const notice = JSON.stringify({ type: "inbox" });
export class Room {
  private listeners = new Map<() => void, string>();
  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    if (req.method === "POST") {
      // The sender supplies hashes of credentials still valid for this participant.
      // A rotated credential must stop receiving even low-information activity hints.
      const authorized = new Set(await req.json<string[]>());
      for (const [wake, token] of this.listeners)
        if (authorized.has(token)) wake();
      for (const ws of this.state.getWebSockets()) {
        try {
          if (authorized.has(this.state.getTags(ws)[0])) ws.send(notice);
          else ws.close(1008, "Reconnect with a current credential");
        } catch {
          ws.close(1011, "Reconnect");
        }
      }
      return new Response(null, { status: 204 });
    }
    const token = req.headers.get("x-backtalk-credential");
    if (!token) return new Response(null, { status: 401 });
    const path = new URL(req.url).pathname;
    if (path === "/ws") {
      const [client, server] = Object.values(new WebSocketPair());
      this.state.acceptWebSocket(server, [token]);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === "/poll") {
      return new Promise((resolve) => {
        const finish = (type: string) => {
          clearTimeout(timer);
          this.listeners.delete(wake);
          resolve(
            Response.json(
              { type },
              { headers: { "Cache-Control": "no-store" } },
            ),
          );
        };
        const wake = () => finish("inbox");
        const timer = setTimeout(() => finish("timeout"), 25000);
        this.listeners.set(wake, token);
      });
    }
    const listeners = this.listeners;
    const enc = new TextEncoder();
    let cancel: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const wake = () =>
          controller.enqueue(enc.encode("data: " + notice + "\n\n"));
        const timer = setTimeout(() => {
          cancel();
          controller.close();
        }, 60000);
        cancel = () => {
          listeners.delete(wake);
          clearTimeout(timer);
        };
        listeners.set(wake, token);
        controller.enqueue(enc.encode(": connected\n\n"));
      },
      cancel() {
        cancel();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
      },
    });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (data === "ping") ws.send("pong");
    else ws.close(1008, "Use authenticated API for writes");
  }
  webSocketClose(ws: WebSocket) {
    ws.close();
  }
  webSocketError(ws: WebSocket) {
    ws.close(1011, "Reconnect");
  }
}

function room(env: Env, id: string) {
  return env.ROOMS.get(env.ROOMS.idFromName(id));
}
export function wake(env: Env, id: string, credentials: string) {
  return room(env, id).fetch("https://room/notify", {
    method: "POST",
    body: credentials,
  });
}
export function realtime(c: Context, mode = "sse") {
  check(["sse", "poll", "ws"].includes(mode), "Choose sse, poll or ws");
  const headers = new Headers({ "x-backtalk-credential": c.actor.token_hash });
  if (mode === "ws") {
    check(
      c.request.headers.get("Upgrade")?.toLowerCase() === "websocket",
      "WebSocket upgrade required",
      426,
    );
    headers.set("Upgrade", "websocket");
  }
  return room(c.env, c.actor.id).fetch("https://room/" + mode, { headers });
}
