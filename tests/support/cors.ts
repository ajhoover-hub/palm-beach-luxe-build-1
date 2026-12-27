// Stand-in for the CORS header map the edge functions spread onto responses.
// Those headers do not decide whether a message is queued or delivered.
export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};
