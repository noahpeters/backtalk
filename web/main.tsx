import { PushPanel } from "./push";
import "@fontsource-variable/inter";
import "./style.css";
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState, useMemo } from "react";
import {
  Activity,
  Bell,
  ListChecks,
  BookOpenCheck,
  Check,
  ChevronDown,
  ChevronsUpDown,
  ClipboardList,
  Eye,
  Folder,
  Hash,
  Inbox,
  Lock,
  Menu,
  MessageSquarePlus,
  Paperclip,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  AppContext,
  directory,
  HttpError,
  info,
  request,
  useApp,
  type Body,
  type Channel,
  type Group,
  type ModalState,
  type Panel,
  type Participant,
  type Saved,
} from "./api";
import { Access } from "./auth";
import { Brand, Empty, IconButton, Modal, Portrait } from "./common";
import { Timeline, Results } from "./messages";
import { Tasks } from "./tasks";
import { People, Records, Diagnostics, PopupContent } from "./tools";

const invitation =
  new URLSearchParams(location.hash.slice(1)).get("invite") || "";
if (invitation) history.replaceState(null, "", location.pathname);
// Keep the opaque link through sign-in, including clicks while signed out.
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (/^[a-f0-9]{32}$/.test(event.data?.push)) {
    history.replaceState(null, "", "#push=" + event.data.push);
    window.dispatchEvent(new Event("backtalk-push"));
  }
});
const storage = "backtalk.accounts";
function Entry() {
  const [accounts, setAccounts] = useState<Saved[]>(() =>
    JSON.parse(sessionStorage.getItem(storage) || "[]"),
  );
  const [join, setJoin] = useState(Boolean(invitation));
  const [error, setError] = useState("");
  function save(list: Saved[], msg = "") {
    sessionStorage.setItem(storage, JSON.stringify(list));
    setAccounts(list);
    setJoin(false);
    setError(msg);
  }
  const signIn = (account: Saved) =>
    save([account, ...accounts.filter((a) => a.id !== account.id)]);
  if (join || !accounts.length)
    return (
      <Access
        invite={join ? invitation : ""}
        initialError={error}
        onAccess={signIn}
        back={accounts.length ? () => setJoin(false) : undefined}
      />
    );
  return (
    <Workspace
      key={accounts[0].token}
      accounts={accounts}
      switchTo={signIn}
      signOut={(msg) => save(accounts.slice(1), msg)}
      add={() => setJoin(true)}
    />
  );
}

const lists = [
  "queues",
  "tasks",
  "channels",
  "participants",
  "projects",
  "teams",
  "history",
  "me",
  "inbox",
  "subscriptions",
  "work",
  "artifacts",
  "decisions",
  "diagnostics",
];
const titles: Record<Panel, string> = {
  tasks: "Tasks",
  messages: "Channels",
  inbox: "Inbox",
  search: "Search messages",
  participants: "Directory",
  work: "Work requests",
  decisions: "Decisions",
  artifacts: "Artifacts",
  diagnostics: "Delivery",
};
function useRealtime(token: string, refresh: (...keys: string[]) => void) {
  const [live, set] = useState(false);
  useEffect(() => {
    let reconnect: number,
      hint: number,
      delay = 2000;
    const controller = new AbortController();
    const update = () => {
      window.clearTimeout(hint);
      hint = window.setTimeout(
        () =>
          refresh(
            "history",
            "inbox",
            "channels",
            "diagnostics",
            "tasks",
            "queues",
            "work",
            "decisions",
            "artifacts",
          ),
        350,
      );
    };
    async function start() {
      try {
        const response = await fetch("/api/realtime?mode=sse", {
          headers: { Authorization: "Bearer " + token },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error();
        const stream = response.body
          .pipeThrough(new TextDecoderStream())
          .getReader();
        set(true);
        // Reconcile durable state across the gap between streams.
        refresh("history", "channels", "inbox");
        delay = 2000;
        let buffer = "";
        while (!controller.signal.aborted) {
          const { done, value } = await stream.read();
          if (done) break;
          buffer += value;
          const events = buffer.split("\n\n");
          buffer = events.pop() || "";
          if (events.some((e) => e.includes('"inbox"'))) update();
        }
      } catch {
        delay = Math.min(delay * 2, 60000);
      }
      if (!controller.signal.aborted) {
        set(false);
        reconnect = window.setTimeout(start, delay);
      }
    }
    function visible() {
      if (document.visibilityState === "visible") refresh();
    }
    document.addEventListener("visibilitychange", visible);
    start();
    return () => {
      document.removeEventListener("visibilitychange", visible);
      controller.abort();
      window.clearTimeout(reconnect);
      window.clearTimeout(hint);
    };
  }, [token, refresh]);
  return live;
}

function Workspace({
  accounts,
  switchTo,
  signOut,
  add,
}: {
  accounts: Saved[];
  switchTo: (v: Saved) => void;
  signOut: (msg?: string) => void;
  add: () => void;
}) {
  const { token } = accounts[0];
  const [me, setMe] = useState<Participant>();
  const [people, setPeople] = useState<Participant[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [projects, setProjects] = useState<Group[]>([]);
  const [teams, setTeams] = useState<Group[]>([]);
  const [view, setView] = useState<Panel>("messages");
  const [selected, setSelected] = useState("");
  const [notifications, configure] = useState(false);
  const [linkedTask, link] = useState("");
  const [thread, setThread] = useState("");
  const [project, choose] = useState("");
  const [observe, toggle] = useState(false);
  const [drawer, show] = useState(false);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [error, fail] = useState("");
  const [revision, update] = useState<Record<string, number>>({});
  const refresh = useCallback(
    (...keys: string[]) =>
      update((r) => {
        const next = { ...r };
        for (const k of keys.length ? keys : lists) next[k] = (r[k] || 0) + 1;
        return next;
      }),
    [],
  );
  const api = useCallback(
    <T,>(action: string, body?: Body) =>
      request<T>(token, action, body).catch((e) => {
        if (e instanceof HttpError && e.status === 401) signOut(e.message);
        throw e;
      }),
    [token],
  );
  useEffect(() => {
    let active = true;
    function resolve(notification: string) {
      if (!/^[a-f0-9]{32}$/.test(notification)) return;
      api<{ channel_id: string; thread_id: string; task_id: string | null }>(
        "push_open",
        { notification },
      )
        .then((r) => {
          if (!active) return;
          history.replaceState(null, "", location.pathname);
          show(false);
          configure(false);
          setModal(null);
          choose("");
          fail("");
          setSelected(r.channel_id);
          setView(r.task_id ? "tasks" : "messages");
          setThread(r.task_id ? "" : r.thread_id);
          link(r.task_id || "");
        })
        .catch(() => {
          if (active)
            fail(
              "Notification unavailable. Check your account and channel access.",
            );
        });
    }
    const receive = () =>
      resolve(new URLSearchParams(location.hash.slice(1)).get("push") || "");
    receive();
    window.addEventListener("backtalk-push", receive);
    return () => {
      active = false;
      window.removeEventListener("backtalk-push", receive);
    };
  }, [api]);
  const live = useRealtime(token, refresh);
  useEffect(() => {
    let ok = true;
    api<Participant>("me")
      .then((p) => {
        if (ok) setMe(p);
      })
      .catch((e) => {
        if (ok) fail(info(e));
      });
    return () => {
      ok = false;
    };
  }, [api, revision.me]);
  function useList<T>(name: string, save: (items: T[]) => void) {
    useEffect(() => {
      let ok = true;
      directory<T>(token, name)
        .then((v) => {
          if (ok) save(v);
        })
        .catch((e) => {
          if (ok) fail(info(e));
        });
      return () => {
        ok = false;
      };
    }, [revision[name], token]);
  }
  useList<Participant>("participants", setPeople);
  useList<Channel>("channels", setChannels);
  useList<Group>("projects", setProjects);
  useList<Group>("teams", setTeams);
  const index = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  if (!me)
    return (
      <main className="loading">
        <Brand />
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button onClick={() => signOut()}>Sign out</button>
          </>
        ) : (
          <p>Opening workspace…</p>
        )}
      </main>
    );
  const name = (id: string) => index.get(id)?.name || "Former participant";
  function label(c: Channel) {
    return c.kind === "channel"
      ? c.name
      : c.members
          .filter((id) => id !== me?.id)
          .map(name)
          .join(", ") || c.name;
  }
  const visible = channels.filter(
    (c) =>
      !c.archived &&
      c.joined &&
      (c.kind !== "channel" || !project || c.project_id === project),
  );
  const channel = selected
    ? channels.find((c) => c.id === selected)
    : visible.find((c) => c.kind === "channel") || visible[0];
  const admin = me.role === "owner" && me.scopes.includes("admin");
  const write =
    me.role !== "observer" && !observe && me.scopes.includes("write");
  function open(panel: Panel, channelId?: string, threadId = "") {
    show(false);
    setModal(null);
    fail("");
    link("");
    setView(panel);
    setThread(threadId);
    if (channelId) {
      const target = channels.find((c) => c.id === channelId);
      if (
        project &&
        target?.kind === "channel" &&
        project !== target.project_id
      )
        choose("");
      setSelected(channelId);
    }
  }
  function setProject(id: string) {
    choose(id);
    setSelected("");
    open("messages");
  }
  function popup(m: ModalState | null) {
    show(false);
    setModal(m);
  }
  const nav = [
    ["inbox", Inbox],
    ["participants", Users],
    ["tasks", ListChecks],
    ["work", ClipboardList],
    ["artifacts", Paperclip],
    ["decisions", BookOpenCheck],
  ] as const;
  const unread = channels.reduce((sum, c) => sum + (c.unread || 0), 0);
  return (
    <AppContext.Provider
      value={{
        me,
        channels,
        channel,
        people,
        teams,
        projects,
        name,
        label,
        panel: view,
        project,
        setProject,
        thread,
        admin,
        write,
        observe: !write,
        replaceToken: (value) => switchTo({ ...accounts[0], token: value }),
        token,
        api,
        refresh,
        revision,
        error: fail,
        modal: popup,
        open,
      }}
    >
      {notifications && <PushPanel close={() => configure(false)} />}
      <div
        className={"shell" + (drawer ? " drawer" : "")}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !modal) {
            show(false);
            if (thread) open("messages");
          }
        }}
      >
        {drawer && (
          <button
            className="scrim"
            aria-label="Hide sidebar"
            onClick={() => show(false)}
          />
        )}
        <aside className="rail" aria-label="Workspace navigation">
          <div className="brand-row">
            <Brand />
            <button
              aria-label="Search messages"
              title="Search messages"
              onClick={() => open("search")}
            >
              <Search />
            </button>
          </div>
          <button
            className="workspace"
            onClick={() => popup({ kind: "account" })}
          >
            <span>{me.workspace_name}</span>
            <ChevronsUpDown />
          </button>
          <div className="rail-scroll">
            <nav>
              {nav.map(([v, Icon]) => (
                <button
                  key={v}
                  className={view === v ? "current" : ""}
                  onClick={() => open(v)}
                >
                  <Icon />
                  {titles[v]}
                  {v === "inbox" && unread > 0 && <b>{unread}</b>}
                </button>
              ))}
            </nav>
            <div className="project-select">
              <Folder />
              <select
                value={project}
                onChange={(e) => setProject(e.target.value)}
                aria-label="Project filter"
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <ChevronDown />
            </div>
            {project && !me.projects.includes(project) && write && (
              <button
                onClick={() =>
                  api("join_project", { id: project })
                    .then(() => refresh())
                    .catch((e) => fail(info(e)))
                }
              >
                Join project
              </button>
            )}
            <nav>
              {[false, true].map((dm) => {
                const rooms = visible.filter(
                  (c) => (c.kind !== "channel") === dm,
                );
                return (
                  <section key={String(dm)}>
                    <div className="rail-heading">
                      {dm ? "Direct messages" : "Channels"}
                      {write && (
                        <IconButton
                          label={dm ? "New direct message" : "Create channel"}
                          icon={dm ? MessageSquarePlus : Plus}
                          onClick={() =>
                            popup({ kind: dm ? "direct" : "channel" })
                          }
                        />
                      )}
                    </div>
                    {rooms.map((c) => (
                      <button
                        key={c.id}
                        className={
                          channel?.id === c.id && view === "messages"
                            ? "current"
                            : ""
                        }
                        onClick={() => open("messages", c.id)}
                      >
                        {dm ? (
                          <Portrait
                            name={label(c)}
                            id={c.members.find((id) => id !== me.id) || c.id}
                            size={22}
                          />
                        ) : c.private ? (
                          <Lock />
                        ) : (
                          <Hash />
                        )}
                        <span>{label(c)}</span>
                        {c.paused && <Pause />}
                        {c.unread > 0 && <b>{c.unread}</b>}
                      </button>
                    ))}
                    {!dm && (
                      <button
                        className="browse"
                        onClick={() => popup({ kind: "join" })}
                      >
                        <Plus />
                        Browse channels
                      </button>
                    )}
                    {dm && !rooms.length && write && (
                      <button
                        className="browse"
                        onClick={() => popup({ kind: "direct" })}
                      >
                        <Plus />
                        Start a conversation
                      </button>
                    )}
                  </section>
                );
              })}
            </nav>
          </div>
          <nav className="lower">
            {admin && write && (
              <button onClick={() => popup({ kind: "invite" })}>
                <UserPlus /> Invite participants
              </button>
            )}
            <button
              className={view === "diagnostics" ? "current" : ""}
              onClick={() => open("diagnostics")}
            >
              <Activity /> Delivery
            </button>
          </nav>
          <div className="userbar">
            <button onClick={() => popup({ kind: "profile" })}>
              <Portrait id={me.id} name={me.name} />
              <span>
                {me.name}
                <small>
                  <i className={live ? "online" : ""} />
                  {live ? "Live updates" : "Reconnecting"}
                </small>
              </span>
            </button>
            {me.type === "human" && write && (
              <IconButton
                label="Notifications"
                icon={Bell}
                onClick={() => configure(true)}
              />
            )}
            <IconButton
              label="Integrations"
              icon={Settings2}
              onClick={() => popup({ kind: "integrations" })}
            />
          </div>
        </aside>
        <main className="main">
          <Header
            title={titles[view]}
            drawer={() => show(true)}
            toggle={() => toggle(!observe)}
          />
          {error && (
            <div role="alert">
              {error}
              <IconButton label="Dismiss" icon={X} onClick={() => fail("")} />
            </div>
          )}
          {(me.workspace_paused || me.paused || !write) && (
            <div className="notice">
              {me.workspace_paused
                ? "Workspace paused"
                : me.paused
                  ? "Your participation is paused"
                  : "Observing · message controls hidden"}
            </div>
          )}
          {view === "messages" ? (
            channel ? (
              <Timeline key={channel.id} />
            ) : (
              <Empty icon={Hash} title="Find your conversation">
                <button
                  className="primary"
                  onClick={() => popup({ kind: "join" })}
                >
                  Browse channels
                </button>
              </Empty>
            )
          ) : view === "search" || view === "inbox" ? (
            <Results key={view} />
          ) : view === "tasks" ? (
            <Tasks key={project} linkedTask={linkedTask} />
          ) : view === "participants" ? (
            <People />
          ) : view === "diagnostics" ? (
            <Diagnostics />
          ) : (
            <Records key={view + project} />
          )}
        </main>
        {modal?.kind === "account" ? (
          <Modal title="Workspace accounts" close={() => popup(null)}>
            <div className="stack">
              {accounts.map((a) => (
                <button
                  key={a.id}
                  onClick={() => {
                    switchTo(a);
                    popup(null);
                  }}
                  className="soft"
                >
                  {a.id === me.id && <Check />}
                  {a.workspace} · {a.name}
                </button>
              ))}
              <button className="primary" onClick={add}>
                <Plus /> Add another account
              </button>
              <button className="soft" onClick={() => signOut()}>
                Sign out of this account
              </button>
            </div>
          </Modal>
        ) : (
          modal && <PopupContent key={modal.kind} m={modal} />
        )}
      </div>
    </AppContext.Provider>
  );
}

function Header({
  title,
  drawer,
  toggle,
}: {
  title: string;
  drawer: () => void;
  toggle: () => void;
}) {
  const {
    panel,
    open,
    me,
    admin,
    write,
    channel: c,
    label,
    modal,
    refresh,
  } = useApp();
  const room = panel === "messages" && c;
  return (
    <header className="top">
      <div className="mobile">
        <IconButton icon={Menu} label="Open sidebar" onClick={drawer} />
      </div>
      {room ? (
        <button className="headline" onClick={() => modal({ kind: "members" })}>
          {c.private ? <Lock /> : c.kind === "channel" ? <Hash /> : <Users />}
          <h1>{label(c)}</h1>
          <ChevronDown />
        </button>
      ) : (
        <h1>{title}</h1>
      )}
      <div className="spacer" />
      {room && (
        <button
          className="flat"
          onClick={() => modal({ kind: "members" })}
          aria-label="Members"
        >
          <Users />
          {c.members.length}
        </button>
      )}
      {panel !== "search" && (
        <span className="mobile">
          <IconButton
            icon={Search}
            label="Search messages"
            onClick={() => open("search")}
          />
        </span>
      )}
      <IconButton icon={RefreshCw} label="Refresh" onClick={() => refresh()} />
      {me.role !== "observer" && (
        <IconButton
          icon={Eye}
          label={write ? "Observe only" : "Participate"}
          active={!write}
          onClick={toggle}
        />
      )}
      {admin && (
        <IconButton
          icon={room && c.paused ? Play : Settings2}
          label="Discussion controls"
          onClick={() => modal({ kind: "control" })}
        />
      )}
    </header>
  );
}
createRoot(document.getElementById("root")!).render(<Entry />);
