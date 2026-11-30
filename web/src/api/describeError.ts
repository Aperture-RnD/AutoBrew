/**
 * Turns any thrown error into a clear, actionable, SAFE message (CLAUDE.md §6: no stack
 * traces or internals). Server-provided messages are used only when they came through the
 * validated uniform error shape, and are rendered as escaped text.
 */
import { ApiClientError } from "./client";

export interface FailureMessage {
  readonly title: string;
  readonly message: string;
  /** Whether retrying the same action might succeed. */
  readonly retryable: boolean;
  /** Support correlation ID from the API, if any. */
  readonly requestId: string | null;
}

/** Describes a failure for display. */
export function describeError(err: unknown): FailureMessage {
  if (!(err instanceof ApiClientError)) {
    return {
      title: "Something went wrong",
      message: "An unexpected error occurred. Please try again.",
      retryable: true,
      requestId: null,
    };
  }
  const f = err.failure;
  switch (f.kind) {
    case "network":
      return {
        title: "Can't reach AutoBrew",
        message: "Check your internet connection. We'll keep trying, or you can retry now.",
        retryable: true,
        requestId: null,
      };
    case "timeout":
      return {
        title: "The server is taking too long",
        message: "The request timed out. Please try again in a moment.",
        retryable: true,
        requestId: null,
      };
    case "unauthorized":
      return {
        title: "Your session has ended",
        message: "Please sign in again.",
        retryable: false,
        requestId: null,
      };
    case "invalid_response":
      return {
        title: "We couldn't verify this data",
        message:
          "The server sent data in an unexpected format, so we're not showing it. This has been logged. Try again shortly.",
        retryable: true,
        requestId: null,
      };
    case "http": {
      const retryable = f.status >= 500 || f.status === 429;
      const fallback = HTTP_FALLBACK[f.code ?? ""] ?? {
        title: f.status >= 500 ? "AutoBrew is having trouble" : "That didn't work",
        message:
          f.status >= 500
            ? "The service is temporarily unavailable. Please try again shortly."
            : "The request was rejected.",
      };
      return {
        title: fallback.title,
        message: f.message || fallback.message,
        retryable,
        requestId: f.requestId,
      };
    }
  }
}

/** Default wording per uniform API error code. */
const HTTP_FALLBACK: Record<string, { title: string; message: string }> = {
  validation_failed: { title: "Check your input", message: "Some values aren't valid." },
  forbidden: { title: "Not allowed", message: "You don't have permission to do that." },
  not_found: { title: "Not found", message: "We couldn't find that node on your account." },
  conflict: { title: "Already in use", message: "That conflicts with the current state." },
  unprocessable: {
    title: "The node can't do that",
    message: "That command doesn't fit what this node reports it can do.",
  },
  rate_limited: { title: "Slow down", message: "Too many requests. Wait a moment and retry." },
  service_unavailable: {
    title: "AutoBrew is temporarily unavailable",
    message: "Please try again in a moment.",
  },
};

/** True when the error is an API 404 (e.g. a node that isn't on this account). */
export function isNotFound(err: unknown): boolean {
  return err instanceof ApiClientError && err.failure.kind === "http" && err.failure.status === 404;
}
