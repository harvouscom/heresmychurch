import { trustRequest } from "../supabase/functions/make-server-283d8046/reviewer-auth.ts";

/**
 * What Harvous HQ, our private Slack app, may ask for: what a reviewer does. Read the queue and decide
 * on it, and find, fix, add, hide or put back a church. Not maintenance, and not the engine's settings.
 * HQ checks who pressed the button before it asks.
 */
const PREFIX = "/make-server-283d8046";
const ALLOWED = [
  /^GET \/moderate\/(pending|hidden)$/,
  /^GET \/moderate\/church\/[^/]+$/,
  /^POST \/moderate\/(approve|reject)\/(suggestion|church)$/,
  /^POST \/moderate\/church\/(edit|add|hide)$/,
  /^POST \/moderate\/(restore|evidence)$/,
  /^GET \/audit\/church\/[^/]+$/,
  /^GET \/churches\/search$/,
];

/** The request as the app should see it, signed in as HQ; null for anything HQ has no business with. */
export function hqRequest(request: Request): Request | null {
  const url = new URL(request.url);
  if (!ALLOWED.some((rule) => rule.test(`${request.method} ${url.pathname}`))) return null;
  url.pathname = PREFIX + url.pathname;
  return trustRequest(new Request(url.toString(), request), { kind: "service", id: "harvous-hq" });
}
