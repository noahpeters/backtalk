import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import ts from "typescript";

const moduleFrom = (file: string) => ({
  type: "esm" as const,
  contents: ts.transpile(readFileSync(file, "utf8"), {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  }),
});

// Exercise actual workerd sockets and Durable Object calls without starting the
// entire web app. Permissions here come from the test fixture, never a live token.
it("isolates realtime rooms and stops sending hints to rotated credentials", async () => {
  const mf = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "transport",
          compatibilityDate: "2026-06-01",
          manifest: {
            mainModule: "test.js",
            modulesRoot: process.cwd(),
            modules: {
              shared: moduleFrom("src/shared.ts"),
              "delivery/room": moduleFrom("src/delivery/room.ts"),
              "test.js": {
                type: "esm",
                contents: `
          import {Room,realtime,wake} from "./delivery/room"
          export {Room}
          export default {async fetch(request,env) {
            const [,id,mode]=new URL(request.url).pathname.split("/")
            if (request.method==="POST")return wake(env,id,await request.text())
            return realtime({request,env,actor:{id,token_hash:"old"}},mode)
          }}`,
              },
            },
          },
          env: {
            ROOMS: {
              type: "durable-object",
              worker: "transport",
              exportName: "Room",
            },
          },
          exports: { Room: { type: "durable-object", storage: "sqlite" } },
        },
      },
    ],
  });
  try {
    const url = new URL("/a/ws", await mf.ready);
    url.protocol = "ws:";
    const socket = new WebSocket(url.href);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
    const pong = new Promise((resolve) =>
      socket.addEventListener("message", (e) => resolve(e.data), {
        once: true,
      }),
    );
    socket.send("ping");
    expect(await pong).toBe("pong");
    const messages: string[] = [];
    const closed = new Promise((resolve) =>
      socket.addEventListener("close", (e) => resolve(e.code)),
    );
    socket.addEventListener("message", (e) => messages.push(String(e.data)));
    const stream = await mf.dispatchFetch("http://test/a/sse");
    const reader = stream.body!.getReader();
    const read = async () =>
      new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toContain("connected");
    const wake = (id: string, token: string) =>
      mf.dispatchFetch("http://test/" + id, {
        method: "POST",
        body: JSON.stringify([token]),
      });
    await wake("b", "old");
    await wake("a", "old");
    expect(await read()).toContain('data: {"type":"inbox"}');
    await reader.cancel();
    await wake("a", "new");
    expect(await closed).toEqual(1008);
    expect(messages).toEqual(['{"type":"inbox"}']);
  } finally {
    await mf.dispose();
  }
}, 15000);
