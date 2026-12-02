import { createClient } from "npm:@supabase/supabase-js@2.49.4";

/* declan's bug tracker.
   /report  — the site and the other functions send what went wrong. Repeats are grouped into one bug.
   /list    — the admin's Bugs page reads them.
   /resolve — the admin marks a bug fixed (it reopens if it happens again) or ignored.
   /health  — for an outside uptime monitor: 200 when the database answers and the scheduled job is running, 503 if not.
   Deploy with JWT verification OFF: errors can happen before someone is signed in. /list and /resolve check the admin themselves.
   Table: error_events (service role only). The admin gets a Slack message the first time a bug shows up and when a fixed bug comes back. */

const url = Deno.env.get("SUPABASE_URL")!;
const secretKeys = Deno.env.get("SUPABASE_SECRET_KEYS");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
  (secretKeys ? JSON.parse(secretKeys).default : "");
const db = createClient(url, serviceKey, { auth: { persistSession: false } });
const slackToken = Deno.env.get("SLACK_BOT_TOKEN") || "";
const SITE = "https://declanbyp.vercel.app";
const KINDS: Record<string, string> = {
  crash: "Something crashed", save: "A save failed", upload: "An upload failed", file: "A file wouldn't load",
  slow: "Too slow", drive: "Google Drive problem", server: "Server problem",
};
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });
const short = (text: unknown, max: number) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

async function caller(request: Request) {
  const token = (request.headers.get("authorization") || "").replace("Bearer ", "");
  if (!token) return { email: "", role: "", server: false };
  if (token === serviceKey) return { email: "", role: "", server: true };
  const { data } = await db.auth.getUser(token);
  const email = data.user?.email?.toLowerCase() || "";
  if (!email) return { email: "", role: "", server: false };
  const { data: member } = await db.from("members").select("role").eq("email", email).maybeSingle();
  return { email, role: member ? member.role : "", server: false };
}

/* Same bug = same kind, same message with the changing bits (numbers, ids) taken out, same place in the code. */
async function fingerprint(kind: string, message: string, stack: string) {
  const plain = message.replace(/[0-9a-f]{8,}|\d+/gi, "#").slice(0, 200);
  const frame = (stack.split(/\n| at /).find((line) => /index\.html|\.ts|\.js/.test(line)) || "").replace(/:\d+:\d+/g, "").replace(/\?[^ )]*/g, "").slice(0, 160);
  const bytes = new TextEncoder().encode(kind + "|" + plain + "|" + frame);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function admins() {
  const { data } = await db.from("members").select("email").eq("role", "admin");
  return (data || []).map((row: any) => row.email as string);
}
async function slack(email: string, text: string) {
  if (!slackToken) return false;
  const who = await (await fetch("https://slack.com/api/users.lookupByEmail?email=" + encodeURIComponent(email), { headers: { Authorization: "Bearer " + slackToken } })).json();
  if (!who.ok) return false;
  const result = await (await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST", headers: { Authorization: "Bearer " + slackToken, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: who.user.id, text, unfurl_links: false }),
  })).json();
  return Boolean(result.ok);
}

/* A few reports a minute per person is plenty; anything more is a loop, not more information. */
const recent = new Map<string, number[]>();
function tooMany(key: string) {
  const now = Date.now();
  const list = (recent.get(key) || []).filter((at) => now - at < 60000);
  list.push(now);
  recent.set(key, list);
  return list.length > 30;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  const path = new URL(request.url).pathname.split("/monitor")[1] || "/";

  if (path.startsWith("/health")) {
    const checks: Record<string, unknown> = {};
    let ok = true;
    try {
      const { error } = await db.from("clients").select("id").limit(1);
      checks.database = error ? "error: " + error.message : "ok";
      if (error) ok = false;
    } catch (problem) { checks.database = "error"; ok = false; }
    const { data: beat } = await db.from("google_folders").select("folder_id").eq("key", "heartbeat/notify").maybeSingle();
    const age = beat ? Math.round((Date.now() - Number(beat.folder_id)) / 60000) : null;
    checks.scheduledJobMinutesAgo = age;
    if (age === null || age > 45) ok = false;
    try {
      const site = await fetch(SITE + "/?health=" + Date.now(), { method: "HEAD" });
      checks.site = site.ok ? "ok" : "status " + site.status;
      if (!site.ok) ok = false;
    } catch (problem) { checks.site = "unreachable"; ok = false; }
    return json({ ok, checks }, ok ? 200 : 503);
  }

  const who = await caller(request);

  if (path.startsWith("/report")) {
    try {
      const body = await request.json().catch(() => ({}));
      const sender = who.server ? "server" : who.email || "signed out";
      const events = Array.isArray(body.events) ? body.events.slice(0, 10) : [];
      if (who.email && who.role === "") return json({ ok: true }); // not on the team: ignore
      let alerted = 0;
      for (const event of events) {
        if (tooMany(sender)) break;
        const kind = KINDS[event.kind] ? String(event.kind) : "crash";
        const message = short(event.message, 300) || "(no message)";
        const stack = short(event.stack, 1500);
        const fp = await fingerprint(kind, message, stack);
        const latest = {
          what: short(event.what, 120), place: short(event.place, 120), post: short(event.post, 40),
          steps: Array.isArray(event.steps) ? event.steps.slice(-12).map((line: unknown) => short(line, 100)) : [],
          device: short(event.device, 200), screen: short(event.screen, 20), stack, by: sender, at: new Date().toISOString(),
          fn: short(event.fn, 40),
        };
        const { data: outcome, error } = await db.rpc("report_error", {
          p_fp: fp, p_kind: kind, p_message: message, p_place: latest.fn || latest.what || latest.place, p_user: who.server ? "server:" + (latest.fn || "?") : who.email, p_latest: latest,
        });
        if (error) { console.error("Couldn't save the report", error.message); continue; }
        // Reports from someone not signed in are kept but never ping anyone, so nobody outside can spam Slack.
        if ((outcome === "new" || outcome === "reopened") && (who.server || who.email)) {
          const head = outcome === "new" ? "🐞 New bug in declan" : "🐞 A bug you marked fixed is back";
          const text = "*" + head + ": " + KINDS[kind] + "*\n" + message +
            (latest.what ? "\n_While: " + latest.what + "_" : "") +
            "\nWho: " + (who.server ? "declan's server (" + (latest.fn || "function") + ")" : sender) +
            "\n<" + SITE + "/#bugs|Open the Bugs page>";
          for (const email of await admins()) if (await slack(email, text)) alerted++;
        }
      }
      return json({ ok: true, alerted });
    } catch (problem) { return json({ error: String((problem as Error).message || problem) }, 500); }
  }

  if (who.role !== "admin") return json({ error: "Only the declan admin can see bugs" }, 401);

  if (path.startsWith("/list")) {
    const { data, error } = await db.from("error_events").select("*").order("last_seen", { ascending: false }).limit(200);
    if (error) return json({ error: error.message }, 500);
    return json({ bugs: data || [] });
  }
  if (path.startsWith("/resolve")) {
    const body = await request.json().catch(() => ({}));
    const status = ["fixed", "open", "ignored"].includes(body.status) ? body.status : "fixed";
    const { error } = await db.from("error_events").update({ status, resolved_at: status === "open" ? null : new Date().toISOString() }).eq("id", body.id);
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }
  return json({ error: "Unknown route" }, 404);
});
