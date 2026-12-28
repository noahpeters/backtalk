import { Check, Clipboard, X, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import mark from "./mark.svg";

export function Brand() {
  return (
    <div className="brand">
      <img src={mark} alt="" width="33" height="33" />
      Backtalk
    </div>
  );
}

export function IconButton({
  label,
  icon: Icon,
  onClick,
  active,
  disabled,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={"icon" + (active ? " selected" : "")}
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon />
    </button>
  );
}

export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="modal-title" onCancel={close}>
      <header>
        <h2 id="modal-title">{title}</h2>
        <IconButton icon={X} label="Close" onClick={close} />
      </header>
      {children}
    </dialog>
  );
}

export function Copy({
  value,
  label = "Copy",
}: {
  value: string;
  label?: string;
}) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (status) {
      const t = setTimeout(() => setStatus(""), 2500);
      return () => clearTimeout(t);
    }
  }, [status]);
  return (
    <button
      type="button"
      className="soft"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setStatus("Copied");
        } catch {
          setStatus("Select and copy manually");
        }
      }}
    >
      {status === "Copied" ? <Check /> : <Clipboard />}
      {status || label}
    </button>
  );
}

export function Portrait({
  id,
  name,
  size = 36,
}: {
  id: string;
  name: string;
  size?: number;
}) {
  const color = [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 7, 0);
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => Array.from(w)[0])
    .join("")
    .toUpperCase();
  return (
    <span
      aria-hidden="true"
      className={"portrait hue" + color}
      style={{ height: size, width: size, fontSize: Math.floor(size * 0.37) }}
    >
      {initials}
    </span>
  );
}

export function Empty({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="empty">
      <span>
        <Icon />
      </span>
      <h2>{title}</h2>
      {children}
    </div>
  );
}
