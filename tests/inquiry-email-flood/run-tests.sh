#!/bin/sh
# Runs the inquiry-email flood checks. They fail while the handlers still
# queue or send every public request.
set -u
cd "$(dirname "$0")/../.."

DENO="${DENO:-deno}"
if ! command -v "$DENO" >/dev/null 2>&1; then
  if [ ! -x /tmp/deno-bin/deno ]; then
    curl -fsSL -o /tmp/deno.zip https://github.com/denoland/deno/releases/download/v2.1.4/deno-x86_64-unknown-linux-gnu.zip
    mkdir -p /tmp/deno-bin
    unzip -qo /tmp/deno.zip -d /tmp/deno-bin
    chmod +x /tmp/deno-bin/deno
  fi
  DENO=/tmp/deno-bin/deno
fi

if [ ! -d /tmp/inquiry-flood-client/node_modules/@supabase/supabase-js ]; then
  mkdir -p /tmp/inquiry-flood-client
  npm install --prefix /tmp/inquiry-flood-client --ignore-scripts --no-audit --no-fund @supabase/supabase-js@2.91.0
fi

status=0

echo "== gateway anon jwt =="
"$DENO" run --no-check --allow-read --allow-write --allow-env --allow-net=jsr.io,registry.npmjs.org,cdn.deno.land tests/inquiry-email-flood/gateway-anon-jwt.ts || status=1

echo "== client invoke =="
node tests/inquiry-email-flood/client-invoke.mjs || status=1

echo "== transactional flood =="
"$DENO" run --no-check --allow-read --allow-env --allow-net --import-map=tests/inquiry-email-flood/deno.json tests/inquiry-email-flood/transactional-flood.ts || status=1

echo "== legacy contact flood =="
"$DENO" run --no-check --allow-read --allow-env --allow-net --import-map=tests/inquiry-email-flood/deno.json tests/inquiry-email-flood/contact-email-flood.ts || status=1

exit "$status"
