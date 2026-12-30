// Always show a visible, generic notification. The server suppresses seen messages.
self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data?.json();
  } catch {
    /* fall back to the inbox */
  }
  const id = /^[a-f0-9]{32}$/.test(data?.id) && !data.test ? data.id : "";
  event.waitUntil(
    self.registration.showNotification("Backtalk", {
      body: data?.test
        ? "Test notification received."
        : "Open Backtalk to view an update.",
      icon: "/push-192.png",
      tag: id || "backtalk",
      data: { id },
    }),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const id = event.notification.data?.id;
  const path = /^[a-f0-9]{32}$/.test(id) ? "/#push=" + id : "/";
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const app = clients.find(
        (client) => new URL(client.url).pathname === "/",
      );
      if (!app) return self.clients.openWindow(path);
      if (path !== "/") app.postMessage({ push: id });
      return app.focus();
    })(),
  );
});
