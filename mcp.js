#!/usr/bin/env node
/*
  Pilot MCP server: lets an agent that drives a browser ask a person to take over.

  Two tools:
    request_human_help(reason)  starts a rescue and returns the link at once
    wait_for_human(id)          waits up to ~25 s per call for the person to finish
  The split keeps every call short, so no MCP client times out while a person works.

  Pilot attaches to the browser your browser MCP launched, through a debugging port that MCP
  opens: Playwright MCP with --config playwright-mcp.json (in this folder), or Chrome DevTools
  MCP with --chromeArg=--remote-debugging-port=9333.

  Configuration (all optional):
    PILOT_CDP_URL   the browser to rescue (default http://127.0.0.1:9333), e.g. a cloud
                    browser's wss:// address; the agent can also pass cdp_url per call
    PILOT_PORT      port of the Pilot server inside this process (default: any free port)
    PILOT_URL       use an already running Pilot server instead
    PILOT_API_KEY, PUBLIC_URL, PILOT_WEBHOOK_URL, TELEGRAM_*: as for server.js (see README)

  Phone rescues: run `node mcp.js pair` once. From then on, rescue links get a public address
  through the relay on pilotapp.dev (PILOT_RELAY=off for a Cloudflare quick tunnel instead), and every rescue buzzes your phone through ntfy.
  `node mcp.js unpair` turns it off.
*/
// stdout carries the MCP messages, so everything else, server.js included, logs to stderr.
console.log = console.error;
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const dns = require("dns");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");
const { version } = require("./package.json");

const log = (...a) => console.error("[pilot-mcp]", ...a);

// Phone rescues. Set up before anything reads the environment: a public link needs a key.
const PHONE_FILE = path.join(os.homedir(), ".pilot", "phone.json");
const readPhone = () => { try { return JSON.parse(fs.readFileSync(PHONE_FILE, "utf8")); } catch { return {}; } };
const savePhone = (o) => { fs.mkdirSync(path.dirname(PHONE_FILE), { recursive: true }); fs.writeFileSync(PHONE_FILE, JSON.stringify(o) + "\n", { mode: 0o600 }); };
const phoneTopic = process.env.PILOT_NTFY_TOPIC || readPhone().ntfy_topic || "";
// Phone rescues need a public address: the relay (default) or, as a fallback, a Cloudflare quick tunnel.
const usePublic = !!phoneTopic && !process.env.PUBLIC_URL && !process.env.PILOT_URL;
const useRelay = usePublic && process.env.PILOT_RELAY !== "off";
const RELAY_URL = (process.env.PILOT_RELAY_URL || "https://pilotapp.dev").replace(/\/$/, "");
if (phoneTopic) process.env.PILOT_NTFY_TOPIC = phoneTopic;
if (usePublic && !process.env.PILOT_API_KEY) process.env.PILOT_API_KEY = crypto.randomBytes(24).toString("hex");

const API_KEY = process.env.PILOT_API_KEY || "";
const CDP_URL = process.env.PILOT_CDP_URL || "http://127.0.0.1:9333";
const LINK_MINUTES = 10;
const requested = new Map(); // id -> { at, link }: when this process asked (expiry uses one clock), and the link
const channels = [process.env.PILOT_WEBHOOK_URL && "the webhook", process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID && "Telegram", phoneTopic && !process.env.PILOT_URL && "the user's phone"].filter(Boolean);
let pilotUrl = (process.env.PILOT_URL || "").replace(/\/$/, "");

const headers = () => ({ "Content-Type": "application/json", ...(API_KEY && { "X-API-Key": API_KEY }) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError && { isError }) });

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// In this process, so it can't outlive it. server.js reads PORT when it loads.
async function startPilotServer() {
  const port = Number(process.env.PILOT_PORT);
  if (port && !(await new Promise((r) => { const s = net.createServer().once("error", () => r(false)).listen(port, () => s.close(() => r(true))); })))
    throw new Error(`PILOT_PORT ${port} is already in use (another agent session?). Pick another port or leave PILOT_PORT unset.`);
  process.env.PORT = String(port || await freePort());
  const { start, PORT } = require("./server");
  await new Promise((resolve, reject) => start(resolve).on("error", reject));
  return `http://localhost:${PORT}`;
}

// A Cloudflare quick tunnel gives the in-process server a public https address. It opens in the
// background at startup (a new address takes ~30 s to work) and is kept while this process runs.
// Anyone can reach it, so the server requires the key that was generated above.
let tunnel = null, cloudflared = null;
process.on("exit", () => cloudflared?.stop());
function openTunnel() {
  if (tunnel) return tunnel;
  const attempt = (async () => {
    const cf = require("cloudflared");
    if (!fs.existsSync(cf.bin)) { log("downloading cloudflared (once)"); await cf.install(cf.bin); }
    const t = cloudflared = cf.Tunnel.quick(pilotUrl);
    const server = require("./server");
    // When this tunnel goes away, links go back to this computer until a new one works.
    const down = () => { if (cloudflared === t) { cloudflared = null; server.setPublicUrl(relay.up ? relay.base : pilotUrl); } if (tunnel === attempt) tunnel = null; };
    t.once("exit", down);
    try {
      const deadline = Date.now() + 45_000;
      const url = await Promise.race([
        new Promise((res, rej) => {
          let why = "cloudflared exited";
          t.on("stderr", (d) => { if (/status 429/.test(d)) why = "Cloudflare is limiting new quick tunnels from this network for now; try again later"; });
          t.once("url", res); t.once("error", rej); t.once("exit", () => rej(new Error(why)));
        }),
        sleep(30_000).then(() => { throw new Error("no address after 30 s"); }),
      ]);
      // A new name takes ~20 s to appear in DNS. Ask public resolvers until it does: asking this
      // machine's resolver too early can make it remember "not found" for minutes.
      const resolver = new dns.promises.Resolver(); resolver.setServers(["1.1.1.1", "8.8.8.8"]);
      for (;;) {
        if (Date.now() > deadline) throw new Error("the address didn't appear in DNS in time");
        try { await resolver.resolve4(new URL(url).hostname); break; }
        catch (e) { if (!["ENOTFOUND", "ENODATA"].includes(e.code)) { await sleep(Math.max(0, Math.min(20_000, deadline - Date.now()))); break; } } // public DNS blocked: just wait
        await sleep(2000);
      }
      for (;;) {
        try { if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) })).ok) break; } catch {}
        if (Date.now() > deadline) throw new Error("the address didn't answer in time");
        await sleep(2000);
      }
      server.setPublicUrl(url);
      log(`public address: ${url}`);
      return url;
    } catch (e) { t.stop(); down(); throw e; }
  })();
  tunnel = attempt;
  attempt.catch(() => { if (tunnel === attempt) tunnel = null; });
  return attempt;
}

// The relay (pilotapp.dev by default) gives rescue links a public address through one outgoing
// connection from this process; it passes the rescue page's requests and stream back to us.
// Whatever the relay asks, this process answers only the rescue page's own routes:
const ROUTES = [
  ["GET", /^\/pilot\/[A-Za-z0-9_-]+$/],
  ["GET", /^\/public\/rescue\.html$/],
  ["GET", /^\/sessions\/[A-Za-z0-9_-]+(\/screenshot)?$/],
  ["POST", /^\/sessions\/[A-Za-z0-9_-]+\/(act|resume)$/],
];
const SAFE_QUERY = /^(\?[A-Za-z0-9_.~%&=+*-]*)?$/;
function allowedRoute(method, pathAndQuery) {
  const i = pathAndQuery.indexOf("?");
  const p = i < 0 ? pathAndQuery : pathAndQuery.slice(0, i), q = i < 0 ? "" : pathAndQuery.slice(i);
  return SAFE_QUERY.test(q) && ROUTES.some(([m, re]) => m === method && re.test(p));
}
const allowedStream = (pathAndQuery) => /^\/ws\?[A-Za-z0-9_.~%&=+*-]*$/.test(pathAndQuery);

const relay = { up: false, base: "", used: 0, cap: 0, waiters: [] };
function startRelay() {
  const WebSocket = require("ws");
  const saved = readPhone();
  const key = saved.relay_key || crypto.randomBytes(24).toString("hex"); // the computer's identity on the relay
  if (!saved.relay_key) savePhone({ ...saved, relay_key: key });
  const local = pilotUrl.replace(/^http/, "ws");
  const instance = crypto.randomBytes(8).toString("hex"); // this process's own address on the relay
  let delay = 1000;
  const connect = () => {
    const ws = new WebSocket(`${RELAY_URL.replace(/^http/, "ws")}/relay`, { maxPayload: 4 * 1024 * 1024,
      headers: { Authorization: `Bearer ${key}`, "X-Pilot-Instance": instance } });
    const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
    const sockets = new Map();
    ws.on("message", async (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== "object") return;
      if (m.t === "hello") {
        if (typeof m.base !== "string" || !/^https?:\/\/[^\s/]+\/\S*$/.test(m.base)) return log("relay sent an unusable address; ignoring it");
        Object.assign(relay, { up: true, base: m.base, used: m.used, cap: m.cap }); delay = 1000;
        require("./server").setPublicUrl(m.base);
        log(`public address (relay): ${m.base}`);
        relay.waiters.splice(0).forEach((r) => r());
      } else if (m.t === "usage") {
        Object.assign(relay, { used: m.used, cap: m.cap });
      } else if (m.t === "req") {
        // Answer only the rescue page's routes, and only from this Pilot, whatever the relay asks.
        const target = typeof m.path === "string" && m.path.startsWith("/") && allowedRoute(m.method, m.path) && new URL(m.path, pilotUrl);
        if (!target || target.origin !== new URL(pilotUrl).origin) {
          return send({ t: "res", id: m.id, status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("Not found").toString("base64") });
        }
        try {
          const headers = { "X-Forwarded-For": "relay" }; // never mistaken for a local agent
          for (const h of ["content-type", "authorization"]) if (m.headers?.[h]) headers[h] = m.headers[h];
          const r = await fetch(target, { method: m.method, headers, redirect: "manual",
            body: m.body ? Buffer.from(m.body, "base64") : undefined, signal: AbortSignal.timeout(25_000) });
          const out = {}; for (const h of ["content-type", "location", "cache-control"]) if (r.headers.get(h)) out[h] = r.headers.get(h);
          send({ t: "res", id: m.id, status: r.status, headers: out, body: Buffer.from(await r.arrayBuffer()).toString("base64") });
        } catch (e) {
          send({ t: "res", id: m.id, status: 502, headers: { "content-type": "text/plain" }, body: Buffer.from(`Pilot couldn't answer: ${e.message}`).toString("base64") });
        }
      } else if (m.t === "wsopen") {
        if (typeof m.path !== "string" || !allowedStream(m.path)) return send({ t: "wsclose", id: m.id });
        const s = new WebSocket(local + m.path, { headers: { "X-Forwarded-For": "relay" } });
        s.queue = []; sockets.set(m.id, s);
        s.on("open", () => { for (const d of s.queue.splice(0)) s.send(d); });
        s.on("message", (data) => send({ t: "wsmsg", id: m.id, data: String(data) }));
        s.on("close", () => { if (sockets.delete(m.id)) send({ t: "wsclose", id: m.id }); });
        s.on("error", () => {});
      } else if (m.t === "wsmsg") {
        const s = sockets.get(m.id); if (!s) return;
        s.readyState === 1 ? s.send(String(m.data)) : s.queue.push(String(m.data));
      } else if (m.t === "wsclose") {
        const s = sockets.get(m.id); sockets.delete(m.id); s?.close();
      }
    });
    ws.on("close", (code) => {
      if (relay.up) log("relay connection lost, reconnecting");
      if (code === 4000) delay = 30_000; // replaced by another connection with this address: don't fight it
      relay.up = false;
      for (const s of sockets.values()) s.close();
      setTimeout(connect, delay); delay = Math.min(delay * 2, 30_000);
    });
    ws.on("error", () => {}); // "close" follows and retries
  };
  connect();
}

// A public address for the next rescue: the relay if it's up (or comes up within a few seconds),
// otherwise a Cloudflare quick tunnel. Throws with the reason if neither works in time.
async function ensurePublic() {
  if (useRelay) {
    if (!relay.up) await Promise.race([new Promise((r) => relay.waiters.push(r)), sleep(8000)]);
    if (relay.up) return "relay";
  }
  await Promise.race([openTunnel(), sleep(25_000).then(() => { throw new Error("it is still starting"); })]);
  return "tunnel";
}

// `node mcp.js pair`: pick an ntfy topic for this computer and check that the phone gets it.
async function pair() {
  const saved = readPhone();
  let topic = saved.ntfy_topic;
  if (!topic) {
    const easy = "abcdefghijkmnpqrstuvwxyz23456789"; // no l/1/o/0: the topic gets typed on a phone
    topic = "pilot-" + Array.from({ length: 12 }, () => easy[crypto.randomInt(easy.length)]).join("");
    savePhone({ ...saved, ntfy_topic: topic });
  }
  if (process.env.PILOT_RELAY === "off") {
    const cf = require("cloudflared");
    if (!fs.existsSync(cf.bin)) { console.error("Downloading cloudflared, used for the public link (once)..."); await cf.install(cf.bin); }
  }
  console.error(`
Phone rescues: your phone buzzes when your agent needs you, and the link works anywhere.

1. Install the free ntfy app on your phone (App Store or Google Play; no account needed).
2. Subscribe to this topic:   ${topic}
   Android: scan the QR code below. iPhone: in ntfy tap +, type the topic, tap Subscribe.
`);
  const ntfy = new URL(process.env.PILOT_NTFY_SERVER || "https://ntfy.sh");
  require("qrcode-terminal").generate(`ntfy://${ntfy.host}/${topic}`, { small: true }, (q) => console.error(q));
  console.error("3. Press Enter to send a test notification.");
  const pressed = await new Promise((r) => { process.stdin.once("data", () => r(true)); process.stdin.once("end", () => r(false)); });
  if (!pressed) { console.error("No Enter received: run `node mcp.js pair` in a terminal to send the test notification."); process.exit(0); }
  const r = await fetch(new URL(topic, ntfy), { method: "POST", headers: { Title: "Pilot is paired", Tags: "white_check_mark" },
    body: "Your phone will buzz here when your agent needs you." }).catch((e) => ({ ok: false, status: e.message }));
  console.error(r.ok ? "Sent. If your phone didn't buzz, check the topic in the app.\nRestart your MCP client so Pilot picks this up."
    : `Couldn't reach ${ntfy.host} (${r.status}). Check your connection and run pair again.`);
  process.exit(r.ok ? 0 : 1);
}

// Is there a browser, and which tab? Only http:// addresses list their tabs; for ws:// the server picks.
async function checkTabs(target, pageUrl) {
  if (!/^https?:/.test(target)) return null;
  let tabs;
  try { tabs = (await (await fetch(`${target.replace(/\/$/, "")}/json/list`, { signal: AbortSignal.timeout(5000) })).json()).filter((t) => t.type === "page"); }
  catch {
    if (target !== CDP_URL) return `No browser is listening at ${target}.`;
    return `No browser is listening at ${target}. Open a page with your browser tools first. If you just did, ` +
      "your browser MCP was started without Pilot's debugging port: for Playwright MCP add " +
      "--config <pilot folder>/playwright-mcp.json, for Chrome DevTools MCP add " +
      "--chromeArg=--remote-debugging-port=9333, then restart it.";
  }
  const real = tabs.filter((t) => !/^(about:blank|chrome:\/\/new-tab-page|chrome:\/\/newtab)/.test(t.url));
  if (!real.length) return `The browser at ${target} has no page open yet. Open the page that needs help first.`;
  const matches = real.filter((t) => t.url.includes(pageUrl));
  if (!matches.length) return `No open tab's URL contains "${pageUrl}". Open tabs: ` + real.map((t) => t.url).join(", ");
  if (matches.length > 1) return `Several tabs match "${pageUrl}": ` + matches.map((t) => t.url).join(", ") +
    ". Call request_human_help again with more of the URL, so the person sees the right one.";
  return null;
}

// Clients that load tools lazily (Claude Code) show the agent these instructions but not the tool descriptions.
const server = new McpServer({ name: "pilot", version }, { instructions:
  "Pilot lets a person take over the browser you are driving, then hands it back. When a browser task needs " +
  "something only a person can do (signing in without credentials you were given, a 2FA, SMS or email code, " +
  "a CAPTCHA or bot check), call request_human_help instead of asking the user for passwords or codes, or " +
  "giving up. Write the rescue link it returns in your reply to the user, then keep calling wait_for_human " +
  "until it no longer says the person is still working or the link is still open.",
});

server.registerTool("request_human_help", {
  description:
    "Ask a person to take over the browser when you're stuck on something only a human can do: " +
    "a login that needs credentials you don't have, a 2FA or SMS code, a CAPTCHA or bot check, " +
    "or a page you still can't get past after one or two tries. Returns a link at once. " +
    "Write the link in your reply to the user before you start waiting (it also goes to any channel " +
    "Pilot is set up with), then call wait_for_human with the returned id until it is no longer waiting. " +
    "Don't use the browser while waiting.",
  inputSchema: {
    reason: z.string().min(1).max(2000).describe("Written to the person who takes over, in one sentence: what to do on the page, e.g. \"Log in to the supplier portal\""),
    page_url: z.string().min(1).describe("The URL of the page that needs help (or a distinctive part of it)"),
    cdp_url: z.string().optional().describe("The browser's CDP address, only if it differs from the one Pilot was set up with"),
  },
}, async ({ reason, page_url, cdp_url }) => {
  if (startError) return text(startError, true);
  const target = cdp_url || CDP_URL;
  const problem = await checkTabs(target, page_url);
  if (problem) return text(problem, true);
  let tunnelNote = "", sent;
  if (usePublic) {
    const via = await ensurePublic().catch((e) => {
      tunnelNote = `Couldn't open the public address for the user's phone (${useRelay ? "the relay at " + RELAY_URL + " is unreachable, and " : ""}${e.message}), so the phone wasn't notified. `;
    });
    if (via === "relay" && relay.cap && relay.used >= relay.cap) {
      tunnelNote = `This computer has used its ${relay.cap} free phone rescues on the relay this month, so the link won't open on the phone (it still opens on this computer). Tell the user: they can ask for more on the page the link shows, or set PILOT_RELAY=off to use a free Cloudflare quick tunnel instead. `;
    }
  }
  try {
    const res = await fetch(`${pilotUrl}/sessions`, {
      method: "POST", headers: headers(), signal: AbortSignal.timeout(45_000),
      body: JSON.stringify({ cdp_url: target, context: reason, target_url: page_url }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return text(`Could not start a rescue: ${data.error || `HTTP ${res.status}`}${data.detail ? ` (${data.detail})` : ""}`, true);
    // The server falls back to the first tab when none matches: don't show a person the wrong page.
    if (data.page_url && !data.page_url.includes(page_url)) {
      await fetch(`${pilotUrl}/sessions/${data.session_id}`, { method: "DELETE", headers: headers() }).catch(() => {});
      return text(`No tab in this browser shows "${page_url}" (Pilot found ${data.page_url}). Check page_url, and that this is the browser you're driving.`, true);
    }
    requested.set(data.session_id, { at: Date.now(), link: data.pilot_url });
    return text(
      `Rescue link: ${data.pilot_url}\nid: ${data.session_id}\n` +
      (data.page_url ? `The person will see ${data.page_url}. ` : "") +
      tunnelNote +
      ((sent = channels.filter((c) => !(tunnelNote && c === "the user's phone"))).length ? `The link was also sent to ${sent.join(" and ")}. ` : "No notification channel is set up, so nobody else has the link: write it in your reply to the user now. ") +
      (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(data.pilot_url) ? "It opens only on this computer. " : "") +
      `It can be opened for ${LINK_MINUTES} minutes. Now call wait_for_human with id "${data.session_id}".`
    );
  } catch (e) {
    return text(`Could not reach the Pilot server at ${pilotUrl}: ${e.message}`, true);
  }
});

server.registerTool("wait_for_human", {
  description:
    "Wait for the person working on a rescue started with request_human_help. Returns when they " +
    "finish, or after `seconds` if they're still working; then call it again with the same id.",
  inputSchema: {
    id: z.string().describe("The id request_human_help returned"),
    seconds: z.number().int().min(1).max(30).optional().describe("How long to wait in this call (default 25)"),
  },
}, async ({ id, seconds = 25 }) => {
  if (startError) return text(startError, true);
  const url = `${pilotUrl}/sessions/${encodeURIComponent(id)}`;
  const release = () => fetch(url, { method: "DELETE", headers: headers() }).catch(() => {});
  const deadline = Date.now() + seconds * 1000;
  try {
    for (;;) {
      const res = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(10_000) });
      if (res.status === 404) return text("This rescue no longer exists: it ended, expired after 30 minutes, or the Pilot server restarted. If you still need help, call request_human_help again.", true);
      if (!res.ok) return text(`The Pilot server answered HTTP ${res.status}${res.status === 401 ? ": check PILOT_API_KEY" : ""}.`, true);
      const s = await res.json();
      if (s.status === "RUNNING") {
        await release();
        return text(`Solved: the person finished.${s.message ? ` Their note: ${s.message}` : ""} Look at the page again before continuing; it may have changed.`);
      }
      if (s.status === "UNSOLVABLE") {
        await release();
        return text(`The person couldn't solve it.${s.message ? ` Their note: ${s.message}` : ""} Try another approach, or stop and tell the user.`, true);
      }
      if (s.status === "DEAD") {
        await release();
        return text("The page or the browser closed during the rescue. Check the browser before going on.", true);
      }
      const left = LINK_MINUTES * 60_000 - (Date.now() - (requested.get(id)?.at ?? Date.parse(s.created_at)));
      if (s.opened === false && left <= 0) {
        await release();
        return text(`Nobody opened the link within ${LINK_MINUTES} minutes, so it expired. Call request_human_help again if someone can help now, or stop and tell the user.`, true);
      }
      if (Date.now() >= deadline) {
        const link = requested.get(id)?.link;
        if (s.opened === undefined) return text(`Still waiting for the person. Call wait_for_human again with id "${id}".`); // older server
        return text(s.opened
          ? `The person has the page open and is still working. Call wait_for_human again with id "${id}".`
          : `Nobody has opened the link yet; it stays open for ${Math.ceil(left / 60_000)} more minute(s). ` +
            `Keep calling wait_for_human with id "${id}" until then, unless the user tells you to stop.` +
            (link ? ` Make sure the user has the link: ${link}` : ""));
      }
      await sleep(1000);
    }
  } catch (e) {
    return text(`Could not reach the Pilot server at ${pilotUrl}: ${e.message}. The rescue may still be open; call wait_for_human again with id "${id}".`, true);
  }
});

// A startup failure is kept and returned by every tool call: MCP clients don't show stderr.
let startError = "";
async function main() {
  if (process.argv[2] === "pair") return pair();
  if (process.argv[2] === "unpair") { fs.rmSync(PHONE_FILE, { force: true }); console.error("Phone rescues are off. Restart your MCP client."); process.exit(0); }
  process.stdin.on("close", () => process.exit(0)); // the client went away
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(0)); // runs the exit handlers: closes the tunnel
  if (!pilotUrl) pilotUrl = await startPilotServer().catch((e) => { startError = `Pilot's server could not start: ${e.message}`; log(startError); return ""; });
  if (!startError) log(`Pilot server: ${pilotUrl}; rescues attach to ${CDP_URL}`);
  if (!startError && useRelay) startRelay();
  else if (!startError && usePublic) openTunnel().catch((e) => log(`public address failed, will retry on the next rescue: ${e.message}`));
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  log(`could not start: ${e.message}`);
  process.exit(1);
});
