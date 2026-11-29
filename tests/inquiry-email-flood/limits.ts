// Spec for the inquiry email flood. These caps are what a fix must enforce.
// The tests call the real handlers and fail while every request is still queued.

/** Raw JSON body length, in bytes, above which the handler must refuse. */
export const MAX_JSON_BODY_BYTES = 8192

/** Each string template field must be refused above this many characters. */
export const MAX_TEMPLATE_FIELD_CHARS = 2000

/**
 * Accepted sends for one source address inside one 10-minute window.
 * A contact submit writes two messages, so ten leaves room for a few retries.
 */
export const MAX_ACCEPTS_PER_SOURCE = 10

/**
 * Accepted sends for one recipient inside one 10-minute window,
 * including when each request presents a different source address.
 * Higher than the per-source cap so the two limits can be told apart:
 * a second source must still be accepted after the first source is full,
 * until this recipient cap is reached.
 */
export const MAX_ACCEPTS_PER_RECIPIENT = 30

export const SOURCE_HEADER = "x-real-ip"
