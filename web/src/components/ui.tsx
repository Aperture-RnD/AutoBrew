/**
 * Small shared UI building blocks: page titles, loading/error/empty states, callouts,
 * status badges and form fields. All text is rendered through React (escaped).
 */
import { useEffect, useId, useRef } from "react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { describeError } from "../api/describeError";
import { formatDateTime, formatRelative } from "../domain/format";
import { useNow } from "../lib/useNow";

/**
 * Page heading that also sets `document.title` and receives focus after client-side
 * navigation, so screen-reader users hear the new page (WCAG 2.4.2 / 2.4.3).
 */
export function PageTitle({ children, title }: { children: ReactNode; title: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} - AutoBrew`;
    ref.current?.focus({ preventScroll: true });
  }, [title]);
  return (
    <h1 ref={ref} tabIndex={-1}>
      {children}
    </h1>
  );
}

/** Polite loading indicator. */
export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="row muted" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

/** Error panel with a safe message and optional retry. */
export function ErrorState({
  error,
  onRetry,
  context,
}: {
  error: unknown;
  onRetry?: () => void;
  context?: string;
}) {
  const f = describeError(error);
  return (
    <div className="callout callout--critical" role="alert">
      <p className="callout__title">
        {context ? `${context}: ` : ""}
        {f.title}
      </p>
      <p>{f.message}</p>
      {f.requestId ? (
        <p className="small muted">
          Reference: <span className="mono">{f.requestId}</span>
        </p>
      ) : null}
      {onRetry && f.retryable ? (
        <button type="button" className="button button--secondary button--small" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** Generic callout. */
export function Callout({
  tone,
  title,
  children,
  role,
}: {
  tone: "critical" | "warning" | "info" | "ok";
  title?: string;
  children: ReactNode;
  role?: "status" | "alert";
}) {
  return (
    <div className={`callout callout--${tone}`} role={role}>
      {title ? <p className="callout__title">{title}</p> : null}
      {children}
    </div>
  );
}

const CONNECTIVITY_TEXT = {
  online: "Online",
  stale: "Stale",
  offline: "Offline",
  never: "No data yet",
} as const;

/** Connectivity badge derived by the API from last-seen time. */
export function ConnectivityBadge({
  connectivity,
}: {
  connectivity: keyof typeof CONNECTIVITY_TEXT;
}) {
  return <span className={`badge badge--${connectivity}`}>{CONNECTIVITY_TEXT[connectivity]}</span>;
}

/** "Updated 2 minutes ago" with the exact time available on hover and to assistive tech. */
export function LastSeen({ iso, prefix = "Updated" }: { iso: string | null; prefix?: string }) {
  const now = useNow(15_000);
  if (!iso) return <span className="muted">Never reported</span>;
  return (
    <span>
      {prefix}{" "}
      <time dateTime={iso} title={formatDateTime(iso)}>
        {formatRelative(iso, now)}
      </time>
    </span>
  );
}

/** Labelled input with hint and error wiring (aria-describedby / aria-invalid). */
export function Field({
  label,
  hint,
  error,
  ...input
}: {
  label: string;
  hint?: string;
  error?: string | null;
} & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;
  const describedBy = [hint ? hintId : null, error ? errId : null].filter(Boolean).join(" ");
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <span id={hintId} className="hint">
          {hint}
        </span>
      ) : null}
      <input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        {...input}
      />
      {error ? (
        <span id={errId} className="field-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}
