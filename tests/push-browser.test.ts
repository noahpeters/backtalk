import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { it, expect, vi, afterEach } from "vitest";
import { guidance } from "../web/push";
afterEach(() => vi.unstubAllGlobals());
it("explains HTTPS, unsupported, denied, and iOS installation before permission", () => {
  vi.stubGlobal("location", { protocol: "http:" });
  expect(guidance()).toContain("HTTPS");
  vi.stubGlobal("location", { protocol: "https:" });
  const browser = { isSecureContext: true };
  vi.stubGlobal("window", browser);
  const nav = { userAgent: "Safari", serviceWorker: {} };
  vi.stubGlobal("navigator", nav);
  expect(guidance()).toContain("does not support");
  vi.stubGlobal("Notification", { permission: "denied" });
  Object.assign(browser, { PushManager: {}, Notification });
  expect(guidance()).toContain("blocked");
  nav.userAgent = "iPad";
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(guidance()).toContain("Add to Home Screen");
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("Notification", { permission: "default" });
  expect(guidance()).toBe("");
});
it("displays generic push and limits navigation to a same-origin opaque fragment", async () => {
  const handlers: Record<string, (e: any) => void> = {};
  const showNotification = vi.fn(),
    openWindow = vi.fn(),
    postMessage = vi.fn(),
    focus = vi.fn();
  const clients = { matchAll: vi.fn().mockResolvedValue([]), openWindow };
  runInNewContext(readFileSync("public/sw.js", "utf8"), {
    URL,
    self: {
      clients,
      registration: { showNotification },
      addEventListener: (name: string, fn: any) => (handlers[name] = fn),
    },
  });
  let pending: Promise<void>;
  const waitUntil = (p: Promise<void>) => {
    pending = p;
  };
  const id = "1".repeat(32);
  handlers.push({
    waitUntil,
    data: { json: () => ({ id, content: "secret", url: "https://evil.test" }) },
  });
  expect(showNotification).toHaveBeenCalledOnce();
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain("secret");
  const click = async (id: string) => {
    handlers.notificationclick({
      notification: { data: { id }, close: vi.fn() },
      waitUntil,
    });
    await pending;
  };
  await click(id);
  expect(openWindow).toHaveBeenCalledWith("/#push=" + id);
  await click("https://evil.test");
  expect(openWindow).toHaveBeenLastCalledWith("/");
  clients.matchAll.mockResolvedValue([
    { url: "https://example.test/", postMessage, focus },
  ]);
  await click(id);
  expect(postMessage).toHaveBeenCalledWith({ push: id });
  expect(focus).toHaveBeenCalled();
});
