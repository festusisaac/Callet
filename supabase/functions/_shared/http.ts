import { env } from "./env.ts";
import { timingSafeEqual } from "./crypto.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-callet-secret",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

/** Accepts the secret as a header, or as ?key= for webhooks that cannot set headers. */
export function hasToolSecret(req: Request): boolean {
  const given = req.headers.get("x-callet-secret") ?? new URL(req.url).searchParams.get("key") ?? "";
  return timingSafeEqual(given, env("CALLET_TOOL_SECRET"));
}

/** Run work after the response is sent (Supabase Edge Runtime). */
export function background(promise: Promise<unknown>) {
  const p = promise.catch((e) => console.error("background task failed", e));
  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(p);
}
