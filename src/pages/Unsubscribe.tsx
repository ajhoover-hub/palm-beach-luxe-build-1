import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Navigation } from "@/components/Navigation";
import { Footer } from "@/components/Footer";
import { SEO } from "@/components/SEO";
import { supabase } from "@/integrations/supabase/client";
import { FunctionsHttpError } from "@supabase/supabase-js";

type State =
  | "loading"
  | "valid"
  | "already"
  | "invalid"
  | "checkFailed"
  | "submitting"
  | "success"
  | "error";

const Unsubscribe = () => {
  const [params] = useSearchParams();
  const token = params.get("token");
  const [state, setState] = useState<State>("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) {
      setState("invalid");
      return;
    }
    let cancelled = false;
    setState("loading");
    (async () => {
      const { data, error } = await supabase.functions.invoke(
        `handle-email-unsubscribe?token=${encodeURIComponent(token)}`,
        { method: "GET" }
      );
      if (cancelled) return;
      if (error) {
        const status = error instanceof FunctionsHttpError ? error.context?.status : undefined;
        // The function answers 400/404 for missing or unknown tokens; anything else is transient.
        setState(status === 400 || status === 404 ? "invalid" : "checkFailed");
        return;
      }
      if (data?.reason === "already_unsubscribed") {
        setState("already");
        return;
      }
      setState(data?.valid === true ? "valid" : "invalid");
    })();
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  const confirm = async () => {
    if (!token) return;
    setState("submitting");
    const { data, error } = await supabase.functions.invoke("handle-email-unsubscribe", {
      body: { token },
    });
    if (error) {
      const status = error instanceof FunctionsHttpError ? error.context?.status : undefined;
      setState(status === 400 || status === 404 ? "invalid" : "error");
      return;
    }
    if (data?.reason === "already_unsubscribed") setState("already");
    else if (data?.success === true) setState("success");
    else setState("error");
  };

  return (
    <>
      <SEO
        title="Email Preferences | Beau Monde Builders Palm Beach"
        description="Manage email preferences for Beau Monde Builders."
        path="/unsubscribe"
        noIndex
      />
      <div className="min-h-screen bg-background flex flex-col">
        <Navigation />
        <main className="flex-1 flex items-center justify-center px-6 py-32">
          <div className="max-w-xl w-full text-center border border-accent/20 bg-card px-10 py-16 shadow-lifted">
            <p className="text-[10px] tracking-[0.4em] uppercase text-accent font-sans font-medium mb-6">
              Email Preferences
            </p>

            {state === "loading" && (
              <>
                <h1 className="font-display italic font-light text-4xl md:text-5xl text-foreground mb-6">
                  Email preferences
                </h1>
                <p className="font-sans text-foreground/70">Verifying your request…</p>
              </>
            )}

            {state === "valid" && (
              <>
                <h1 className="font-display italic font-light text-4xl md:text-5xl text-foreground mb-6">
                  Unsubscribe from emails
                </h1>
                <p className="font-sans text-foreground/70 leading-relaxed mb-10">
                  Confirm below and you will no longer receive emails from Beau Monde Builders.
                </p>
                <button
                  onClick={confirm}
                  className="bg-primary text-primary-foreground px-12 py-5 text-[11px] font-sans tracking-[0.3em] uppercase ring-1 ring-inset ring-accent/30 hover:ring-accent/60 transition-all duration-500"
                >
                  Confirm Unsubscribe
                </button>
              </>
            )}

            {state === "submitting" && (
              <p className="font-sans text-foreground/70">Updating your preferences…</p>
            )}

            {state === "success" && (
              <>
                <h1 className="font-display italic font-light text-4xl md:text-5xl text-foreground mb-6">
                  You have been unsubscribed
                </h1>
                <p className="font-sans text-foreground/70 leading-relaxed">
                  You will no longer receive emails from Beau Monde Builders. If this was a mistake, please contact us at (561) 646-8992.
                </p>
              </>
            )}

            {state === "already" && (
              <>
                <h1 className="font-display italic font-light text-4xl md:text-5xl text-foreground mb-6">
                  Already unsubscribed
                </h1>
                <p className="font-sans text-foreground/70 leading-relaxed">
                  This address has already been removed from our email list.
                </p>
              </>
            )}

            {(state === "checkFailed" || state === "error") && (
              <>
                <h1 className="font-display italic font-light text-4xl md:text-5xl text-foreground mb-6">
                  Something went wrong
                </h1>
                <p className="font-sans text-foreground/70 leading-relaxed mb-10">
                  We could not update your email preferences right now. Please try again, or reach out to us directly at (561) 646-8992 or aj@bmbpalmbeach.com.
                </p>
                <button
                  onClick={state === "error" ? confirm : () => setAttempt((n) => n + 1)}
                  className="bg-primary text-primary-foreground px-12 py-5 text-[11px] font-sans tracking-[0.3em] uppercase ring-1 ring-inset ring-accent/30 hover:ring-accent/60 transition-all duration-500"
                >
                  Try Again
                </button>
              </>
            )}

            {state === "invalid" && (
              <>
                <h1 className="font-display italic font-light text-4xl md:text-5xl text-foreground mb-6">
                  Link no longer valid
                </h1>
                <p className="font-sans text-foreground/70 leading-relaxed">
                  This unsubscribe link is invalid or has expired. Please reach out to us directly at (561) 646-8992 or aj@bmbpalmbeach.com.
                </p>
              </>
            )}
          </div>
        </main>
        <Footer />
      </div>
    </>
  );
};

export default Unsubscribe;