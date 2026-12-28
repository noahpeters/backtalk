import { check, type Context, type Env } from "../shared";

// Presence signals, never message data, are fanned out per participant. A
// reconnecting client always reconciles using durable history/inbox cursors.
const notice = JSON.stringify({ type: "inbox" });
export class Room {
  private listeners = new Set<() => void>();
  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    if (req.method === "POST") {
      for (const wake of this.listeners) wake();
      for (const ws of this.state.getWebSockets()) {
        try {
          ws.send(notice);
        } catch {
          ws.close(1011, "Reconnect");
        }
      }
      return new Response(null, { status: 204 });
    }
    const path = new URL(req.url).pathname;
    if (path === "/ws") {
      const [client, server] = Object.values(new WebSocketPair());
      this.state.acceptWebSocket(server);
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
        this.listeners.add(wake);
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
        listeners.add(wake);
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
export function wake(env: Env, id: string) {
  return room(env, id).fetch("https://room/notify", { method: "POST" });
}
export function realtime(c: Context, mode = "sse") {
  check(["sse", "poll", "ws"].includes(mode), "Choose sse, poll or ws");
  const headers = new Headers();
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
