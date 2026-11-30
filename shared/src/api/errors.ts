/**
 * Uniform API error shape (CLAUDE.md §6). No stack traces or internals ever reach a
 * client; `requestId` lets support correlate with server logs.
 *
 * BOLA rule: a node that does not exist and a node owned by someone else both return
 * 404 `not_found`, so callers cannot probe which node IDs exist.
 */
import { z } from 'zod';

/** Error codes and their HTTP statuses. */
export const API_ERROR_STATUS = {
  validation_failed: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  unprocessable: 422,
  rate_limited: 429,
  internal: 500,
  service_unavailable: 503,
} as const;
export type ApiErrorCode = keyof typeof API_ERROR_STATUS;
export const API_ERROR_CODES = Object.keys(API_ERROR_STATUS) as [ApiErrorCode, ...ApiErrorCode[]];

/** One field-level validation problem (only for `validation_failed`). */
export const ApiErrorDetail = z.strictObject({
  path: z.string().max(256),
  issue: z.string().max(256),
});

export const ApiError = z.strictObject({
  error: z.strictObject({
    code: z.enum(API_ERROR_CODES),
    /** Safe, user-presentable message. */
    message: z.string().min(1).max(512),
    requestId: z.string().min(1).max(128),
    details: z.array(ApiErrorDetail).max(20).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;

/** Builds an ApiError body. */
export function apiError(
  code: ApiErrorCode,
  message: string,
  requestId: string,
  details?: { path: string; issue: string }[],
): ApiError {
  return { error: { code, message, requestId, ...(details ? { details: details.slice(0, 20) } : {}) } };
}
