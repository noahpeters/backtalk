import { deviceId } from "./push";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import Markdown from "react-markdown";
import {
  AtSign,
  CheckCheck,
  ChevronRight,
  Hash,
  Inbox,
  MessageSquare,
  MessagesSquare,
  Paperclip,
  Reply,
  Search,
  SendHorizontal,
  Smile,
  X,
} from "lucide-react";
import {
  human,
  info,
  stamp,
  useApp,
  useDebounced,
  usePage,
  type Body,
  type Message,
  type Page,
} from "./api";
import { Empty, IconButton, Portrait } from "./common";
const kinds = [
  "discussion",
  "question",
  "answer",
  "request",
  "response",
  "proposal",
  "decision",
  "status",
  "handoff",
  "review_request",
  "review_result",
  "artifact",
  "notification",
  "acknowledgment",
];
function LinkedFile({ id }: { id: string }) {
  const { modal, api, error } = useApp();
  return (
    <button
      className="soft"
      onClick={() =>
        api<import("./api").RecordItem>("artifact", { id, metadata_only: true })
          .then((item) => modal({ kind: "record", item }))
          .catch((e) => error(info(e)))
      }
    >
      <Paperclip /> View artifact
    </button>
  );
}
function Post({
  item: m,
  compact = false,
  inside = false,
}: {
  item: Message;
  compact?: boolean;
  inside?: boolean;
}) {
  const {
    people,
    name,
    api,
    refresh,
    open,
    modal,
    write,
    error,
    panel,
    channels,
    label,
    me,
  } = useApp();
  const [react, show] = useState(false);
  const sender = people.find((p) => p.id === m.sender_id);
  const room = channels.find((c) => c.id === m.channel_id);
  const jump = () => open("messages", m.channel_id, m.thread_id || m.id);
  async function action(action: string, body: Body) {
    try {
      await api(action, { message_id: m.id, ...body });
      refresh("history", "inbox", "channels");
      show(false);
    } catch (e) {
      error(info(e));
    }
  }
  return (
    <article className="post" data-message={m.id}>
      <button
        className="face"
        onClick={() => sender && modal({ kind: "participant", id: sender.id })}
      >
        <Portrait id={m.sender_id} name={name(m.sender_id)} />
        <span className="sr-only">View sender</span>
      </button>
      <div className="post-body">
        {compact && room && (
          <button className="link small" onClick={jump}>
            #{label(room)} <ChevronRight />
          </button>
        )}
        <div className="byline">
          <strong>{name(m.sender_id)}</strong>
          {sender && sender.type !== "human" && (
            <span className="tag">
              {sender.type === "service" ? "App" : "AI"}
            </span>
          )}
          <time title={stamp(m.created_at)}>
            {compact
              ? stamp(m.created_at)
              : new Date(m.created_at).toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                })}
          </time>
          {m.type !== "discussion" && (
            <span className="tag">{human(m.type)}</span>
          )}
          {m.priority && m.priority !== "normal" && (
            <span className="tag warm">{m.priority}</span>
          )}
          {m.expects_response && (
            <span className="tag">Response requested</span>
          )}
        </div>
        {!!m.mentions?.length && (
          <div className="mentions">
            {m.mentions.map((id) => (
              <button
                key={id}
                onClick={() => modal({ kind: "participant", id })}
              >
                @{name(id)}
              </button>
            ))}
          </div>
        )}
        <div className="markdown">
          <Markdown
            skipHtml
            components={{
              img: ({ alt }) => <span>{alt}</span>,
              a: ({ href, children }) =>
                href && /^https?:\/\//i.test(href) ? (
                  <a href={href} rel="noopener noreferrer" target="_blank">
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
            }}
          >
            {m.content}
          </Markdown>
        </div>
        {m.deadline && <small>Due {stamp(m.deadline)}</small>}
        {m.references
          ?.filter((x) => /^https?:\/\//i.test(x))
          .map((x) => (
            <a key={x} href={x} rel="noopener noreferrer" target="_blank">
              {x}
            </a>
          ))}
        {m.artifacts?.map((id) => (
          <LinkedFile key={id} id={id} />
        ))}
        {m.payload && Object.keys(m.payload).length > 0 && (
          <details>
            <summary>Structured data</summary>
            <pre>{JSON.stringify(m.payload, null, 2)}</pre>
          </details>
        )}
        <div className="post-actions">
          {Object.entries(m.reactions || {}).map(([emoji, ids]) => (
            <button
              key={emoji}
              className={"chip" + (ids.includes(me.id) ? " selected" : "")}
              title={ids.map(name).join(", ")}
              disabled={!write}
              onClick={() => action("react", { emoji })}
            >
              {emoji} {ids.length}
            </button>
          ))}
          {!inside && (
            <button className="flat small" onClick={jump}>
              <Reply />
              {m.reply_to || !write ? "View thread" : "Reply"}
            </button>
          )}
          {write && (
            <IconButton
              label="Add reaction"
              icon={Smile}
              onClick={() => show(!react)}
            />
          )}
          {react &&
            write &&
            ["👍", "❤️", "✅", "👀"].map((emoji) => (
              <button key={emoji} onClick={() => action("react", { emoji })}>
                {emoji}
              </button>
            ))}
          {panel === "inbox" && (
            <button
              className="flat small"
              onClick={() => action("ack", { status: "read" })}
            >
              <CheckCheck /> Mark read
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

function Composer({ root }: { root?: string }) {
  const {
    me,
    channel: c,
    people,
    api,
    refresh,
    error,
    modal,
    write,
    label,
  } = useApp();
  const [type, setType] = useState("discussion");
  const [expects, setExpects] = useState(false);
  const [priority, setPriority] = useState("normal");
  const [mentions, tag] = useState<string[]>([]);
  const [picker, show] = useState(false);
  const [content, set] = useState("");
  const [sending, busy] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const pending = useRef({ body: "", key: "" });
  if (!c) return null;
  if (c.archived || c.paused || c.stopped)
    return (
      <div className="notice">
        {c.archived
          ? "Archived"
          : c.stopped
            ? "Discussion ended"
            : "Discussion paused"}
      </div>
    );
  if (!write || me.paused || me.workspace_paused) return null;
  const members = people.filter(
    (p) => p.id !== me.id && c.members.includes(p.id),
  );
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!content.trim() || sending) return;
    const body = {
      channel_id: c!.id,
      reply_to: root,
      type,
      priority,
      content: content.trim(),
      mentions,
      expects_response: expects,
    };
    const signature = JSON.stringify(body);
    if (signature !== pending.current.body)
      pending.current = { body: signature, key: crypto.randomUUID() };
    busy(true);
    try {
      await api("send", { ...body, idempotency_key: pending.current.key });
      pending.current = { body: "", key: "" };
      set("");
      tag([]);
      show(false);
      setExpects(false);
      setPriority("normal");
      setType("discussion");
      refresh("history", "channels");
      requestAnimationFrame(() => textarea.current?.focus());
    } catch (e) {
      error(info(e));
    } finally {
      busy(false);
    }
  }
  return (
    <form className="composer" onSubmit={submit}>
      {picker && (
        <div className="mention-box">
          {members.length ? (
            members.map((p) => (
              <label key={p.id}>
                <input
                  type="checkbox"
                  checked={mentions.includes(p.id)}
                  onChange={(e) =>
                    tag(
                      e.target.checked
                        ? [...mentions, p.id]
                        : mentions.filter((x) => x !== p.id),
                    )
                  }
                />
                {p.name}
              </label>
            ))
          ) : (
            <button type="button" onClick={() => modal({ kind: "members" })}>
              Manage members
            </button>
          )}
        </div>
      )}
      {!!mentions.length && (
        <div className="mentions">
          {mentions.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => tag(mentions.filter((x) => x !== id))}
            >
              @{members.find((p) => p.id === id)?.name} ×
            </button>
          ))}
        </div>
      )}
      <textarea
        rows={2}
        disabled={sending}
        ref={textarea}
        value={content}
        onChange={(e) => set(e.target.value)}
        onKeyDown={(e) => {
          if (
            e.key === "Enter" &&
            !e.nativeEvent.isComposing &&
            !e.shiftKey &&
            !matchMedia("(pointer:coarse)").matches
          ) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
        aria-label={root ? "Thread reply" : "Message"}
        placeholder={
          root
            ? "Reply in thread…"
            : "Message " + (c.kind === "channel" ? "#" : "") + label(c)
        }
      />
      <div className="toolbar">
        <IconButton
          icon={Paperclip}
          label="Publish artifact"
          onClick={() => modal({ kind: "artifacts", id: root })}
        />
        <IconButton
          icon={AtSign}
          label="Mention participants"
          active={picker}
          onClick={() => show(!picker)}
        />
        <select
          aria-label="Message type"
          value={type}
          onChange={(e) => {
            setType(e.target.value);
            setExpects(
              ["question", "request", "review_request"].includes(
                e.target.value,
              ),
            );
          }}
        >
          {kinds.map((k) => (
            <option key={k} value={k}>
              {human(k)}
            </option>
          ))}
        </select>
        <select
          aria-label="Priority"
          value={priority}
          onChange={(e) => setPriority(e.target.value)}
        >
          {["normal", "low", "high", "urgent"].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
        <label title="Ask for a response">
          <input
            type="checkbox"
            checked={expects}
            onChange={(e) => setExpects(e.target.checked)}
          />
          Request reply
        </label>
        <button
          className="primary send"
          disabled={!content.trim() || sending}
          aria-label={root ? "Send reply" : "Send message"}
        >
          <SendHorizontal />
        </button>
      </div>
    </form>
  );
}

function Feed({ root }: { root?: string }) {
  const { me } = useApp();
  const {
    channel: c,
    api,
    revision,
    error,
    refresh,
    label,
    write,
    admin,
    modal,
  } = useApp();
  const [page, setPage] = useState<Page<Message>>({ items: [] });
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const scroll = useRef<number | null>(null);
  const newest = useRef(0);
  const id = c!.id;
  useEffect(() => {
    let active = true;
    async function load() {
      const fresh: Message[] = [];
      let before: number | undefined;
      do {
        const batch: Page<Message> = await api("history", {
          channel_id: id,
          thread_id: root,
          before,
        });
        fresh.push(...batch.items);
        before = batch.next;
      } while (before && newest.current && before > newest.current);
      if (!active) return;
      const el = viewport.current;
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 100)
        scroll.current = 0;
      newest.current = fresh[0]?.seq || 0;
      setPage((old) => {
        const seen = new Set(fresh.map((m) => m.id));
        const rest = old.items.filter((m) => !seen.has(m.id));
        return {
          items: [...fresh, ...rest],
          next: rest.length ? old.next : before,
        };
      });
      setReady(true);
    }
    load().catch((e) => {
      if (active) error(info(e));
    });
    return () => {
      active = false;
    };
  }, [api, id, root, revision.history, error]);
  async function older() {
    setBusy(true);
    try {
      const data: Page<Message> = await api("history", {
        channel_id: id,
        thread_id: root,
        before: page.next,
      });
      const el = viewport.current!;
      scroll.current = el.scrollHeight - el.scrollTop;
      setPage((old) =>
        old.next === page.next
          ? { items: [...old.items, ...data.items], next: data.next }
          : old,
      );
    } catch (e) {
      error(info(e));
    } finally {
      setBusy(false);
    }
  }
  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && scroll.current !== null) {
      el.scrollTop = el.scrollHeight - scroll.current;
      scroll.current = null;
    }
  }, [page]);
  const latest = page.items[0];
  useEffect(() => {
    if (
      !root ||
      !latest ||
      latest.thread_id !== root ||
      latest.sender_id === me.id ||
      Date.now() - latest.created_at > 10000
    )
      return;
    const id = deviceId(me.id);
    const el = viewport.current?.querySelector(
      '[data-message="' + latest.id + '"]',
    );
    if (!id || !el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          entries.some((e) => e.intersectionRatio >= 0.8) &&
          document.visibilityState === "visible" &&
          document.hasFocus() &&
          !document.querySelector("dialog[open],.shell.drawer")
        ) {
          observer.disconnect();
          void api("push_seen", { id, message_id: latest.id }).catch(() => {});
        }
      },
      { threshold: 0.8 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [root, latest, me.id, api]);
  const ordered = [...page.items].reverse();
  return (
    <section className="feed">
      {!!c?.unread && !root && (
        <button
          className="read"
          onClick={() =>
            api("ack", { channel_id: id })
              .then(() => refresh("channels", "inbox"))
              .catch((e) => error(info(e)))
          }
        >
          <CheckCheck />
          {c.unread} unread · Mark channel read
        </button>
      )}
      <div className="posts" ref={viewport}>
        {page.next && (
          <button className="more link" disabled={busy} onClick={older}>
            Load earlier messages
          </button>
        )}
        {ready && !ordered.length && c && (
          <Empty
            icon={c.kind === "channel" ? Hash : MessagesSquare}
            title={label(c)}
          >
            <p>
              {write
                ? "Start the conversation or bring another participant in."
                : "Messages will appear here."}
            </p>
            {write && c.kind === "channel" && (
              <button
                className="soft"
                onClick={() => modal({ kind: admin ? "invite" : "members" })}
              >
                {admin ? "Invite participants" : "View members"}
              </button>
            )}
          </Empty>
        )}
        {ordered.map((m, i) => {
          const day = new Date(m.created_at);
          return (
            <div key={m.id}>
              {(!i ||
                day.toDateString() !==
                  new Date(ordered[i - 1].created_at).toDateString()) && (
                <div className="day">
                  {day.toLocaleDateString(undefined, {
                    weekday: "short",
                    month: "long",
                    day: "numeric",
                  })}
                </div>
              )}
              <Post item={m} inside={Boolean(root)} />
            </div>
          );
        })}
      </div>
      <Composer root={root} />
    </section>
  );
}
export function Timeline() {
  const { thread, open } = useApp();
  return (
    <div className={"discussion" + (thread ? " threaded" : "")}>
      <Feed />
      {thread && (
        <section className="thread">
          <header>
            <h2>Thread</h2>
            <IconButton
              icon={X}
              label="Close thread"
              onClick={() => open("messages")}
            />
          </header>
          <Feed root={thread} key={thread} />
        </section>
      )}
    </div>
  );
}

export function Results() {
  const { panel } = useApp();
  const [q, set] = useState("");
  const input = useDebounced(q);
  const search = panel === "search";
  const { items, next, more, busy } = usePage<Message>(
    search ? "history" : "inbox",
    search ? { q: input || undefined } : {},
  );
  return (
    <section className="scroll">
      {search && (
        <label className="filter">
          <Search />
          <input
            placeholder="Search across conversations"
            aria-label="Search text"
            value={q}
            onChange={(e) => set(e.target.value)}
          />
        </label>
      )}
      {!busy && !items.length && (
        <Empty
          icon={search ? MessageSquare : Inbox}
          title={search ? "No matching messages" : "You’re caught up"}
        >
          <p>
            {search
              ? "Try different keywords."
              : "New messages will appear here."}
          </p>
        </Empty>
      )}
      {items.map((m) => (
        <Post item={m} compact key={m.id} />
      ))}
      {next && (
        <button className="more link" disabled={busy} onClick={more}>
          Show more
        </button>
      )}
    </section>
  );
}
