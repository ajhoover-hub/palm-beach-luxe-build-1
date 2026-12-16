-- Suppression lookups now use the canonical mailbox (lowercased, trimmed, plus
-- tag removed, googlemail.com mapped to gmail.com, dots removed from gmail.com
-- local parts). Add a canonical row for every existing suppression so rows
-- written under another spelling keep blocking that mailbox.
WITH parts AS (
  SELECT
    reason,
    metadata,
    created_at,
    split_part(split_part(lower(btrim(email)), '@', 1), '+', 1) AS local_part,
    split_part(lower(btrim(email)), '@', 2) AS domain
  FROM public.suppressed_emails
  WHERE lower(btrim(email)) ~ '^[^[:space:]@]+@[^[:space:]@]+$'
),
canonical AS (
  SELECT
    CASE
      WHEN domain IN ('gmail.com', 'googlemail.com') THEN replace(local_part, '.', '') || '@gmail.com'
      ELSE local_part || '@' || domain
    END AS email,
    reason,
    metadata,
    created_at
  FROM parts
)
INSERT INTO public.suppressed_emails (email, reason, metadata)
SELECT DISTINCT ON (email) email, reason, metadata
FROM canonical
WHERE email NOT LIKE '@%'
ORDER BY email, created_at
ON CONFLICT (email) DO NOTHING;
