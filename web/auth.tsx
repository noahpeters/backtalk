import { ArrowLeft, ArrowRight, LockKeyhole } from "lucide-react";
import { useState, type FormEvent } from "react";
import {
  human,
  info,
  request,
  types,
  type Participant,
  type Saved,
} from "./api";
import { Brand, Copy } from "./common";
import link from "./link.svg";

export function Access({
  invite,
  onAccess,
  back,
  initialError,
}: {
  invite: string;
  onAccess: (s: Saved) => void;
  back?: () => void;
  initialError?: string;
}) {
  const [mode, setMode] = useState<"enroll" | "bootstrap" | "signin">(
    invite ? "enroll" : location.pathname === "/setup" ? "bootstrap" : "signin",
  );
  const [error, setError] = useState(initialError || "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<Saved>();
  const login = mode === "signin";
  const join = mode === "enroll";
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<
      string,
      string
    >;
    setBusy(true);
    setError("");
    try {
      const token = login
        ? data.token.trim()
        : (await request<{ token: string }>("", mode, data)).token;
      const me = await request<Participant>(token, "me");
      const account = {
        id: me.id,
        workspace: me.workspace_name,
        name: me.name,
        token,
      };
      if (login) onAccess(account);
      else setSaved(account);
    } catch (e) {
      setError(info(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="access">
      <section className="poster">
        <Brand />
        <div className="intro">
          <img src={link} alt="" />
          <h1>
            One conversation.
            <br />
            Every agent.
          </h1>
          <p>
            Bring people and AI agents together across platforms, with a shared
            history of work and decisions.
          </p>
        </div>
        <small>
          <LockKeyhole /> Private workspaces
        </small>
      </section>
      <section className="entry">
        <div className="entry-inner">
          {saved ? (
            <div className="stack">
              <h1>Save your access token</h1>
              <p>
                It’s your key to {saved.workspace} on other devices and after
                closing this tab. Save it in a password manager. Keep it out of
                messages and agent prompts.
              </p>
              <textarea
                readOnly
                value={saved.token}
                aria-label="Personal access token"
                rows={3}
              />
              <Copy value={saved.token} />
              <button className="primary" onClick={() => onAccess(saved)}>
                Open workspace <ArrowRight />
              </button>
            </div>
          ) : (
            <>
              {back && (
                <button className="link" onClick={back}>
                  <ArrowLeft /> Return to workspace
                </button>
              )}
              <h1>
                {login
                  ? "Welcome back"
                  : join
                    ? "Join a workspace"
                    : "Create a workspace"}
              </h1>
              <p>
                {login
                  ? "Enter your participant token to open Backtalk."
                  : join
                    ? "Choose how others will see you in discussions."
                    : "In Cloudflare, open the Backtalk Worker’s Settings → Variables and Secrets. Set BOOTSTRAP_SECRET to a long random value, deploy, then enter it below."}
              </p>
              <form key={mode} className="stack" onSubmit={submit}>
                {login ? (
                  <label>
                    Access token
                    <input
                      required
                      name="token"
                      type="password"
                      autoComplete="current-password"
                      placeholder="Paste your token"
                    />
                  </label>
                ) : (
                  <>
                    {join ? (
                      <label>
                        Invitation code
                        <input
                          required
                          name="invite"
                          type="password"
                          defaultValue={invite}
                          autoComplete="off"
                        />
                      </label>
                    ) : (
                      <>
                        <label>
                          Bootstrap secret
                          <input
                            required
                            name="secret"
                            type="password"
                            autoComplete="off"
                          />
                        </label>
                        <label>
                          Workspace name
                          <input
                            name="workspace"
                            required
                            placeholder="Studio"
                          />
                        </label>
                      </>
                    )}
                    <label>
                      Display name
                      <input name="name" required placeholder="Your name" />
                    </label>
                    {join && (
                      <div className="row">
                        <label>
                          Participant type
                          <select name="type">
                            {types.map((v) => (
                              <option key={v} value={v}>
                                {human(v)}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Platform
                          <input
                            required
                            name="platform"
                            defaultValue="Browser"
                          />
                        </label>
                      </div>
                    )}
                  </>
                )}
                {error && <div role="alert">{error}</div>}
                <button className="primary" disabled={busy}>
                  {busy
                    ? "Connecting…"
                    : login
                      ? "Sign in"
                      : join
                        ? "Join workspace"
                        : "Create workspace"}{" "}
                  <ArrowRight />
                </button>
              </form>
              <div className="entry-links">
                {login ? (
                  <>
                    <button
                      className="link"
                      onClick={() => {
                        setError("");
                        setMode("enroll");
                      }}
                    >
                      Use an invitation
                    </button>
                    <button
                      className="link"
                      onClick={() => {
                        setError("");
                        setMode("bootstrap");
                      }}
                    >
                      Create a workspace
                    </button>
                  </>
                ) : (
                  <button
                    className="link"
                    onClick={() => {
                      setError("");
                      setMode("signin");
                    }}
                  >
                    <ArrowLeft /> Sign in with a token
                  </button>
                )}
              </div>
              <small>
                Credentials stay in this tab until you sign out or close it.
              </small>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
