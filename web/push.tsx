import { useEffect, useState } from "react";
import { info, useApp, type Body } from "./api";
import { Modal } from "./common";

type Settings = {
  public_key: string | null;
  devices: { id: string; label: string; created_at: number }[];
  muted: string[];
  following: boolean;
};
const storage = (id: string) => "backtalk.push." + id;
export function deviceId(id: string) {
  try {
    return localStorage.getItem(storage(id));
  } catch {
    return null;
  }
}
export function guidance() {
  if (location.protocol !== "https:" || !window.isSecureContext)
    return "Notifications require HTTPS.";
  if (
    (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) &&
    !matchMedia("(display-mode: standalone)").matches &&
    !(navigator as Navigator & { standalone?: boolean }).standalone
  )
    return "On iOS or iPadOS 16.4 or later, use Share → Add to Home Screen. Open Backtalk from that icon and sign in to enable notifications.";
  if (!(
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  ))
    return "This browser does not support Web Push.";
  if (Notification.permission === "denied")
    return "Notifications are blocked. Allow Backtalk in browser or system notification settings, then reopen this panel.";
  return "";
}
export function PushPanel({ close }: { close: () => void }) {
  const { api, me, channel, thread, panel } = useApp();
  const channel_id = channel?.joined ? channel.id : undefined;
  const thread_id = (channel_id && panel === "messages" && thread) || undefined;
  const [settings, set] = useState<Settings>();
  const [worker, ready] = useState<ServiceWorkerRegistration>();
  const [message, note] = useState("");
  const [busy, wait] = useState(false);
  const [revision, refresh] = useState(0);
  const [name, label] = useState("My device");
  const hint = guidance();
  useEffect(() => {
    if (location.protocol !== "https:") return;
    let active = true;
    api<Settings>("push_settings", { channel_id, thread_id })
      .then((data) => {
        if (active) set(data);
      })
      .catch((e) => note(info(e)));
    if (!hint)
      navigator.serviceWorker
        .register("/sw.js")
        .then(() => navigator.serviceWorker.ready)
        .then((reg) => {
          if (active) ready(reg);
        })
        .catch(() => note("Could not start notification support."));
    return () => {
      active = false;
    };
  }, [api, channel_id, thread_id, hint, revision]);
  const current = deviceId(me.id);
  async function act(work: () => Promise<void>) {
    wait(true);
    note("");
    try {
      await work();
    } catch (e) {
      note(guidance() || info(e));
    } finally {
      wait(false);
      refresh((x) => x + 1);
    }
  }
  function enable() {
    if (!worker || !settings?.public_key) return;
    const applicationServerKey = Uint8Array.from(
      atob(settings.public_key.replaceAll("-", "+").replaceAll("_", "/")),
      (v) => v.charCodeAt(0),
    );
    // Keep subscribe directly on the button event stack, including on Safari.
    const pending = worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
    void act(async () => {
      const subscription = await pending;
      const result = await api<{ id: string }>("push_subscribe", {
        subscription: subscription.toJSON(),
        label: name,
      });
      localStorage.setItem(storage(me.id), result.id);
      note("This device is registered.");
    });
  }
  function preference(scope: string, enabled: boolean, body: Body) {
    return (
      <button
        disabled={busy}
        className="soft"
        onClick={() =>
          act(async () => {
            await api("push_preference", { ...body, enabled: !enabled });
          })
        }
      >
        {enabled ? "Mute" : "Unmute"} {scope}
      </button>
    );
  }
  return (
    <Modal title="Notifications" close={close}>
      <div className="stack">
        <p>
          Get direct messages, mentions, requests, task assignments and replies
          to followed threads. Lock screens show no message text.
        </p>
        {hint && <p>{hint}</p>}
        {settings && (
          <>
            {!settings.public_key && (
              <p>Web Push is not configured on this server.</p>
            )}
            {!hint && settings.public_key && (
              <>
                <label>
                  Device name
                  <input
                    value={name}
                    maxLength={60}
                    onChange={(e) => label(e.target.value)}
                  />
                </label>
                <button
                  className="primary"
                  disabled={busy || !worker || !name.trim()}
                  onClick={enable}
                >
                  Enable on this device
                </button>
              </>
            )}
            {preference("account", !settings.muted.includes("account"), {})}
            {channel_id &&
              preference("this channel", !settings.muted.includes(channel_id), {
                channel_id,
              })}
            {thread_id && (
              <button
                className="soft"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    await api("push_preference", {
                      channel_id,
                      thread_id,
                      enabled: !settings.following,
                    });
                  })
                }
              >
                {settings.following ? "Unfollow" : "Follow"} this thread
              </button>
            )}
            {settings.devices.map((d) => (
              <div className="stack" key={d.id}>
                <strong>
                  {d.label} {current === d.id ? "(this device)" : ""} ·{" "}
                  {new Date(d.created_at).toLocaleDateString()}
                </strong>
                <button
                  className="soft"
                  disabled={busy || !settings.public_key}
                  onClick={() =>
                    act(async () => {
                      await api("push_test", { id: d.id });
                      note("Test queued. Check that device.");
                    })
                  }
                >
                  Send test notification
                </button>
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      await api("push_revoke", { id: d.id });
                      if (d.id === current) {
                        localStorage.removeItem(storage(me.id));
                        await (
                          await worker?.pushManager.getSubscription()
                        )?.unsubscribe();
                      }
                    })
                  }
                >
                  Revoke device
                </button>
              </div>
            ))}
          </>
        )}
        {message && <p role="status">{message}</p>}
      </div>
    </Modal>
  );
}
