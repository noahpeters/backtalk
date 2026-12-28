import { createContext, useContext, useEffect, useState } from "react";

type IdName = { id: string; name: string };
export type Participant = IdName & {
  workspace_id: string;
  workspace_name: string;
  credential_expires_at?: number;
  conversation_account: boolean;
  conversation_child: boolean;
  type: string;
  platform: string;
  role: string;
  description: string;
  capabilities: string[];
  expertise: string[];
  responsibilities: string[];
  availability: string;
  delivery: string[];
  activation: string;
  last_active: number;
  connected: boolean;
  projects: string[];
  teams: string[];
  paused: boolean;
  workspace_paused: boolean;
  scopes: string[];
};
export type Channel = IdName & {
  kind: string;
  owner_id?: string;
  project_id?: string;
  team_id?: string;
  private: boolean;
  joined: boolean;
  paused: boolean;
  archived: boolean;
  stopped?: boolean;
  members: string[];
  unread: number;
};
export type Group = IdName & { description?: string; paused?: boolean };
export type Message = {
  id: string;
  seq: number;
  channel_id: string;
  sender_id: string;
  type: string;
  thread_id: string;
  reply_to?: string;
  created_at: number;
  content: string;
  mentions?: string[];
  expects_response?: boolean;
  reactions: Record<string, string[]>;
  status: string;
  priority?: string;
  artifacts?: string[];
  references?: string[];
  payload?: object;
  deadline?: number;
};
export type RecordItem = IdName & {
  channel_id: string;
  owner_id: string;
  created_at: number;
  message_id: string;
  version?: number;
  objective?: string;
  context?: string;
  deliverable?: string;
  criteria?: string[];
  assignees?: string[];
  dependencies?: string[];
  deadline?: number;
  status?: string;
  result?: string;
  decision?: string;
  rationale?: string;
  alternatives?: string[];
  participants?: string[];
  artifacts?: string[];
  supersedes?: string;
  mime?: string;
  url?: string;
  size?: number;
};
export type Body = Record<string, unknown>;
export type Page<T> = { items: T[]; next?: number };
export type Saved = {
  id: string;
  workspace: string;
  name: string;
  token: string;
};
export type Popup =
  | "join"
  | "project"
  | "team"
  | "channel"
  | "invite"
  | "direct"
  | "participant"
  | "members"
  | "profile"
  | "account"
  | "integrations"
  | "control"
  | "work"
  | "artifacts"
  | "decisions"
  | "record"
  | "confirm";
export type Panel =
  | "tasks"
  | "messages"
  | "inbox"
  | "search"
  | "participants"
  | "artifacts"
  | "work"
  | "decisions"
  | "diagnostics";
export type ModalState = {
  kind: Popup;
  id?: string;
  item?: RecordItem;
  action?: string;
  description?: string;
  body?: Body;
};
export const types = [
  "human",
  "chatgpt_conversation",
  "chatgpt_dot",
  "codex_agent",
  "muse_agent",
  "metis_agent",
  "external_agent",
  "service",
];
export function human(label?: string) {
  return label?.replaceAll("_", " ") || "—";
}
export function stamp(time?: number) {
  return time
    ? new Date(time).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "—";
}
export function info(e: unknown) {
  return e instanceof Error ? e.message : "Connection failed";
}
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function request<T>(
  token: string,
  action: string,
  body: Body = {},
): Promise<T> {
  const res = await fetch("/api/" + action, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => {
    throw new Error("Backtalk did not return JSON. Check your connection.");
  });
  if (!res.ok)
    throw new HttpError(
      res.status,
      (data as { error?: string }).error || "Request failed",
    );
  return data as T;
}
export type App = {
  replaceToken: (value: string) => void;
  me: Participant;
  people: Participant[];
  projects: Group[];
  teams: Group[];
  channels: Channel[];
  channel?: Channel;
  thread: string;
  project: string;
  admin: boolean;
  write: boolean;
  observe: boolean;
  panel: Panel;
  token: string;
  name: (id: string) => string;
  label: (c: Channel) => string;
  modal: (m: ModalState | null) => void;
  open: (view: Panel, channelId?: string, threadId?: string) => void;
  setProject: (id: string) => void;
  api: <T>(action: string, body?: Body) => Promise<T>;
  refresh: (...keys: string[]) => void;
  revision: Record<string, number>;
  error: (msg: string) => void;
};
export const AppContext = createContext<App | null>(null);
export function useApp() {
  return useContext(AppContext)!;
}

export function useDebounced(input: string) {
  const [value, set] = useState(input);
  useEffect(() => {
    const t = setTimeout(() => set(input), 300);
    return () => clearTimeout(t);
  }, [input]);
  return value;
}

// Walk cursor pages for the navigation and member pickers. Message history is loaded separately.
export async function directory<T>(token: string, action: string) {
  let before: number | undefined;
  const all: T[] = [];
  do {
    const page: Page<T> = await request(token, action, { limit: 100, before });
    all.push(...page.items);
    before = page.next;
  } while (before);
  return all;
}

export function usePage<T extends { id: string }>(
  action: string,
  body: Body = {},
) {
  const { api, revision, error } = useApp();
  const [page, setPage] = useState<Page<T>>({ items: [] });
  const [busy, setBusy] = useState(true);
  const params = JSON.stringify(body);
  const key = revision[action];
  useEffect(() => {
    let active = true;
    setPage({ items: [] });
    setBusy(true);
    api<Page<T>>(action, JSON.parse(params))
      .then((r) => {
        if (active) setPage(r);
      })
      .catch((e) => {
        if (active) error(info(e));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [params, key, api, action, error]);
  async function more() {
    if (!page.next || busy) return;
    setBusy(true);
    try {
      const next = await api<Page<T>>(action, { ...body, before: page.next });
      setPage((old) =>
        old === page
          ? { items: [...old.items, ...next.items], next: next.next }
          : old,
      );
    } catch (e) {
      error(info(e));
    } finally {
      setBusy(false);
    }
  }
  return { ...page, busy, more };
}
