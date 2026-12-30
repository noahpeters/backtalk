import { useEffect, useState } from "react";
import { info, useApp, type Body } from "./api";
import { Modal } from "./common";

type Test = {
  id: string;
  device_id: string;
  state:
    "queued" | "attempted" | "failed" | "rejected" | "accepted" | "cancelled";
  attempts: number;
  provider: string | null;
  http_status: number | null;
  reason: string | null;
  retry_at: number | null;
  created_at: number;
};
function testAdvice(t: Test) {
  if (t.reason === "ineligible" || t.state === "cancelled")
    return "Check your account, sign in again and enable this device.";
  if (
    t.reason === "subscription" ||
    t.http_status === 410 ||
    t.http_status === 404
  )
    return "Registration unavailable. Enable notifications on the target device again.";
  if (
    t.reason === "payload" ||
    t.reason === "vapid" ||
    t.http_status === 401 ||
    t.http_status === 403
  )
    return "Ask the operator to verify the VAPID key pair and subject. Re-enable if the public key changed.";
  if (t.state === "rejected" || t.state === "failed")
    return "Share this test ID and error with the operator.";
  if (t.state === "accepted")
    return "If no banner appears, check notification permissions and Focus on the target device. On iPhone or iPad, use the installed Home Screen app.";
  return "Refresh to check progress. If unchanged after five minutes, share the test ID with the operator.";
}
function TestStatus({
  test,
  worker,
  refresh,
}: {
  test: Test;
  worker?: ServiceWorkerRegistration;
  refresh: () => void;
}) {
  const [received, confirm] = useState(false);
  useEffect(() => {
    if (!worker?.getNotifications || received) return;
    let active = true;
    const tag = "test-" + test.id;
    async function check() {
      const shown = await worker!.getNotifications({ tag }).catch(() => []);
      if (
        active &&
        shown.some((n) => n.tag === tag && n.data?.test_id === test.id)
      )
        confirm(true);
    }
    void check();
    const timer = setInterval(check, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [test.id, worker, received]);
  const state = {
    queued: "Queued",
    attempted: "Attempt in progress",
    accepted: "Provider accepted",
    rejected: "Provider rejected",
    failed: "Attempt failed",
    cancelled: "Cancelled",
  }[test.state];
  return (
    <div className="stack" role="status">
      <strong>
        {state}
        {test.attempts > 0 ? " · Attempt " + test.attempts : ""}
      </strong>
      <small style={{ overflowWrap: "anywhere" }}>
        Test {test.id} · {new Date(test.created_at).toLocaleString()}
      </small>
      {test.provider && (
        <span>
          {test.provider}
          {test.http_status ? " · HTTP " + test.http_status : ""}
          {test.reason ? " · " + test.reason : ""}
        </span>
      )}
      {!test.provider && test.reason && <span>{test.reason}</span>}
      {test.retry_at && (
        <span>
          Retry eligible from {new Date(test.retry_at).toLocaleTimeString()}.
        </span>
      )}
      <span>
        {received
          ? "Notification confirmed on this device."
          : "Device receipt unverified."}
      </span>
      {!received && <span>{testAdvice(test)}</span>}
      <button className="soft" onClick={refresh}>
        Refresh test status
      </button>
    </div>
  );
}

type Settings = {
  test: Test | null;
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
  const [testId, track] = useState<string>();
  const [worker, ready] = useState<ServiceWorkerRegistration>();
  const [message, note] = useState("");
  const [busy, wait] = useState(false);
  const [revision, refresh] = useState(0);
  const [name, label] = useState("My device");
  const hint = guidance();
  useEffect(() => {
    if (location.protocol !== "https:") return;
    let active = true;
    api<Settings>("push_settings", { channel_id, thread_id, test_id: testId })
      .then((data) => {
        if (active) set(data);
      })
      .catch((e) => note(info(e)));
    return () => {
      active = false;
    };
  }, [api, channel_id, thread_id, revision, testId]);
  useEffect(() => {
    let active = true;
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
  }, [hint]);
  useEffect(() => {
    const t = settings?.test;
    if (!t || (!t.retry_at && !["queued", "attempted"].includes(t.state)))
      return;
    if (Date.now() - t.created_at > 10 * 60_000) return;
    const timer = setTimeout(
      () => refresh((x) => x + 1),
      Date.now() - t.created_at < 15000 ? 2000 : 15000,
    );
    return () => clearTimeout(timer);
  }, [settings]);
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
            {settings.test && (
              <section className="stack">
                <strong>
                  {settings.devices.find(
                    (d) => d.id === settings.test?.device_id,
                  )?.label ?? "Previous device"}{" "}
                  · Test notification
                </strong>
                <TestStatus
                  key={settings.test.id}
                  test={settings.test}
                  worker={worker}
                  refresh={() => refresh((x) => x + 1)}
                />
              </section>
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
                      const r = await api<{ test_id: string }>("push_test", {
                        id: d.id,
                      });
                      track(r.test_id);
                      set({
                        ...settings,
                        test: {
                          id: r.test_id,
                          device_id: d.id,
                          state: "queued",
                          attempts: 0,
                          created_at: Date.now(),
                          provider: null,
                          http_status: null,
                          reason: null,
                          retry_at: null,
                        },
                      });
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
