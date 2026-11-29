// Stand-in for npm:@supabase/supabase-js@2/cors.
// The handler only copies these headers onto its response.
export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}
