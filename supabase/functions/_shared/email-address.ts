const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

// Reduces an address to the single key used for suppression and unsubscribe
// rows, so that spellings a provider delivers to the same mailbox (case,
// surrounding whitespace, plus tags, Gmail dots, googlemail.com) share one key.
// Returns null for anything that is not one plain address.
export function canonicalEmail(address: unknown): string | null {
  if (typeof address !== 'string') return null
  const trimmed = address.trim().toLowerCase()
  if (!/^[^\s@,;<>()"]+@[^\s@,;<>()"]+$/.test(trimmed)) return null

  const at = trimmed.indexOf('@')
  let local = trimmed.slice(0, at)
  let domain = trimmed.slice(at + 1)

  const plus = local.indexOf('+')
  if (plus >= 0) local = local.slice(0, plus)

  if (GMAIL_DOMAINS.has(domain)) {
    domain = 'gmail.com'
    local = local.replaceAll('.', '')
  }

  if (!local || !domain || domain.startsWith('.') || domain.endsWith('.') || !domain.includes('.')) {
    return null
  }
  return `${local}@${domain}`
}

// Key for writing a suppression row. Falls back to the lowercased value so an
// unparseable address reported by the provider is still recorded.
export function suppressionKey(address: string): string {
  return canonicalEmail(address) ?? address.trim().toLowerCase()
}
