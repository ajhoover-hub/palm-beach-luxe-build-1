// Caller-supplied contact fields end up in mailto:/tel: links and in the
// To: of confirmation emails, so only one plain address or one plain dial
// string is accepted. Anything that could add recipients, URI parameters,
// or header lines (?, &, =, ;, ",", %, newlines and other control
// characters, whitespace other than a space in phones) is rejected rather
// than stripped; only surrounding whitespace is trimmed.

const EMAIL_PATTERN =
  /^[A-Za-z0-9_'+-]+(?:\.[A-Za-z0-9_'+-]+)*@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/
const EMAIL_MAX_LENGTH = 254

const PHONE_PATTERN = /^\+?[0-9(). -]+$/
const PHONE_MAX_LENGTH = 40
const PHONE_MIN_DIGITS = 7
const PHONE_MAX_DIGITS = 20

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

function trimmedField(value: unknown): string | undefined {
  if (typeof value !== 'string' || CONTROL_CHARACTERS.test(value)) return undefined
  return value.trim()
}

export function contactEmail(value: unknown): string | undefined {
  const email = trimmedField(value)
  if (email === undefined) return undefined
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) return undefined
  return email
}

export function contactPhone(value: unknown): string | undefined {
  const phone = trimmedField(value)
  if (phone === undefined) return undefined
  if (phone.length > PHONE_MAX_LENGTH || !PHONE_PATTERN.test(phone)) return undefined
  const digits = phone.replace(/[^0-9]/g, '').length
  if (digits < PHONE_MIN_DIGITS || digits > PHONE_MAX_DIGITS) return undefined
  return phone
}

export function mailtoHref(value: unknown): string | undefined {
  const email = contactEmail(value)
  if (!email) return undefined
  const at = email.lastIndexOf('@')
  return `mailto:${encodeURIComponent(email.slice(0, at))}@${encodeURIComponent(email.slice(at + 1))}`
}

export function telHref(value: unknown): string | undefined {
  const phone = contactPhone(value)
  if (!phone) return undefined
  return `tel:${encodeURIComponent(phone)}`
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

/**
 * Returns a copy of `data` with `email` and `phone` replaced by their
 * validated form (blank values are dropped), or null if either is present
 * but not a single plain address / dial string.
 */
export function normalizeContactFields<T extends Record<string, unknown>>(data: T): T | null {
  const result: Record<string, unknown> = { ...data }
  const fields = [
    ['email', contactEmail],
    ['phone', contactPhone],
  ] as const
  for (const [key, parse] of fields) {
    const raw = data[key]
    if (isBlank(raw)) {
      delete result[key]
      continue
    }
    const value = parse(raw)
    if (!value) return null
    result[key] = value
  }
  return result as T
}
