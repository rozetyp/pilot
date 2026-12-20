/*
  Pilot server: hand a stuck automated browser to a human, then give it back.

  The agent calls POST /sessions with its browser's CDP URL. Pilot attaches over CDP,
  streams the page to a rescue link, relays the human's clicks and keys, and flips the
  session to RUNNING (solved) or UNSOLVABLE when the human finishes. The agent polls
  GET /sessions/:id and carries on with the same page.

  Configuration (all optional): see README.md#configuration
*/

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const puppeteer = require("puppeteer-core");
const { WebSocketServer } = require("ws");
const { version } = require("./package.json");

const PORT = Number(process.env.PORT) || 3001;
let PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, ""); // mcp.js can switch it to a tunnel
const SECRET = process.env.PILOT_SECRET || crypto.randomBytes(32).toString("hex");
const API_KEY = process.env.PILOT_API_KEY || "";
const WEBHOOK_URL = process.env.PILOT_WEBHOOK_URL || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const NTFY_TOPIC = process.env.PILOT_NTFY_TOPIC || "";
const NTFY_SERVER = (process.env.PILOT_NTFY_SERVER || "https://ntfy.sh").replace(/\/$/, "");

const LINK_TTL_MS = 10 * 60 * 1000;     // rescue link validity
const SESSION_TTL_MS = 30 * 60 * 1000;  // abandoned sessions are reaped after this

const app = express();
const server = http.createServer(app);
app.use(express.json({ limit: "1mb" }));

// --- State ---------------------------------------------------------------

const sessions = new Map();

// --- Auth ----------------------------------------------------------------
// Two principals can touch a session:
//   agent    = the caller that created it. If PILOT_API_KEY is set it must send X-API-Key;
//              without a key, only programs on this machine connecting directly count: not
//              through a proxy or tunnel (they add forwarding headers), and not a web page
//              that rebinds a domain to 127.0.0.1 (its Host header isn't localhost).
//   operator = the human who opened the rescue link. Opening a valid (unexpired) link hands
//              the rescue page the session's operator key (Authorization: Bearer <key>).
//              The link itself never authorizes an API call, so it stops working at expiry.
// Everyone else gets 404, so session IDs can't be probed.

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
function isLocalDirect(req) {
  const addr = req.socket.remoteAddress || "";
  const host = (req.headers.host || "").replace(/:\d+$/, "").toLowerCase();
  return (addr === "::1" || addr.startsWith("127.") || addr.startsWith("::ffff:127."))
    && LOCAL_HOSTS.includes(host) && !req.headers["x-forwarded-for"] && !req.headers.forwarded;
}
const isAgent = (req) => API_KEY ? safeEqual(req.headers["x-api-key"], API_KEY) : isLocalDirect(req);
const agentError = () => API_KEY ? "Missing or invalid X-API-Key"
  : "PILOT_API_KEY is not set, so this server only accepts agents connecting directly to localhost. Set it to use Pilot from Docker, a proxy or another machine.";

function isOperator(req, s) {
  const bearer = (req.headers.authorization || "").replace(/^Bearer /, "");
  return safeEqual(bearer, s.operatorKey);
}

const isActive = (s) => s.status === "PAUSED_NEEDS_HUMAN";

function getSessionFor(req, res, allow) {
  const s = sessions.get(req.params.id);
  if (!s || !allow(s)) {
    res.status(404).json({ error: "Session not found" });
    return null;
  }
  return s;
}

// Operator-only, and only while the rescue is open. After Done, nobody can drive the browser.
function requireActiveOperator(req, res) {
  const s = getSessionFor(req, res, (s) => isOperator(req, s));
  if (!s) return null;
  if (!isActive(s)) {
    res.status(409).json({ error: "Rescue is no longer active", status: s.status });
    return null;
  }
  return s;
}

// --- Rescue tokens (HMAC-signed, expiring) --------------------------------

function generateToken(sessionId) {
  const payload = `${sessionId}|${Date.now() + LINK_TTL_MS}`;
  const sig = crypto.createHmac("sha256", SECRET).update(payload).digest("hex");
  return Buffer.from(`${payload}|${sig}`).toString("base64url");
}

function verifyToken(token) {
  try {
    const [sessionId, expiresAt, sig] = Buffer.from(token, "base64url").toString("utf8").split("|");
    if (!sessionId || !expiresAt || !sig) return null;
    if (Date.now() > parseInt(expiresAt, 10)) return null;
    const expected = crypto.createHmac("sha256", SECRET).update(`${sessionId}|${expiresAt}`).digest("hex");
    return safeEqual(sig, expected) ? { sessionId } : null;
  } catch {
    return null;
  }
}

// --- Notifications -------------------------------------------------------
// The rescue link is always printed to stdout. It can also go to a webhook
// (Slack and Discord incoming webhooks both work), Telegram, and/or a phone through ntfy.

async function notify({ session_id, pilot_url, context }) {
  const text = `Agent needs help: ${context || "no context given"}\n${pilot_url}`;
  console.log(`[${session_id}] ${text.replace("\n", "\n  ")}`);
  const jobs = [];
  if (WEBHOOK_URL) {
    jobs.push(fetch(WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // `text` is what Slack reads, `content` is what Discord reads; the rest is for custom receivers.
      body: JSON.stringify({ text, content: text, session_id, pilot_url, context: context || null }),
    }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }));
  }
  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    jobs.push(fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
    }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }));
  }
  // ntfy (a free push app) buzzes a phone. A localhost link wouldn't open there, so it isn't sent.
  if (NTFY_TOPIC && !LOCAL_HOSTS.includes(new URL(pilot_url).hostname)) {
    jobs.push(fetch(`${NTFY_SERVER}/${NTFY_TOPIC}`, {
      method: "POST",
      headers: { Title: "Your agent needs you", Click: pilot_url, Priority: "high", Tags: "raising_hand" },
      body: Buffer.from(context || "Tap to take over the browser.").subarray(0, 3500).toString(), // ntfy's limit is 4096 bytes
    }).then((r) => { if (!r.ok) throw new Error(`ntfy HTTP ${r.status}`); }));
  }
  for (const r of await Promise.allSettled(jobs)) {
    if (r.status === "rejected") console.log(`[${session_id}] notification failed: ${r.reason.message}`);
  }
}

// The stream is scaled to fit 1280x800, so the rescue page needs the real CSS viewport
// to map a click on the image back to page coordinates.
async function readViewport(page) {
  try {
    return await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  } catch {
    return null;
  }
}

// --- CDP screencast ------------------------------------------------------

// Each rescue page gets the newest frame only, and at most two it hasn't confirmed ("ack").
// Sending every frame lets them queue up on a slow phone link (behind a tunnel, where this
// server can't see the queue), and the view falls further and further behind.
function sendFrame(ws, data) {
  if (ws.readyState !== 1) return;
  if ((ws.inFlight || 0) >= 2) { ws.latest = data; return; }
  ws.inFlight = (ws.inFlight || 0) + 1;
  ws.send(data);
}

async function startScreencast(session) {
  try {
    const cdp = await session.page.createCDPSession();
    session.cdp = cdp;
    session.watchers = new Set();
    session.screencastActive = true;

    cdp.on("Page.screencastFrame", ({ data, sessionId: frameId }) => {
      cdp.send("Page.screencastFrameAck", { sessionId: frameId }).catch(() => {});
      for (const ws of session.watchers || []) sendFrame(ws, data);
    });
    cdp.on("CDPSession.Disconnected", () => {
      session.screencastActive = false;
      for (const ws of session.watchers || []) if (ws.readyState === 1) ws.send("__DEAD__");
    });

    await cdp.send("Page.startScreencast", {
      format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1,
    });
  } catch (e) {
    console.log(`[screencast] failed to start: ${e.message}`);
    session.screencastActive = false;
  }
}

async function stopScreencast(session) {
  session.screencastActive = false;
  if (session.cdp) {
    await session.cdp.send("Page.stopScreencast").catch(() => {});
    // Deliberately no cdp.detach(): on some providers (Browserbase) detaching from a
    // shared target can close the agent's page. Dropping the reference is enough.
    session.cdp = null;
  }
  for (const ws of session.watchers || []) ws.close();
  session.watchers = null;
}

// --- Live stream (WebSocket) ---------------------------------------------

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const s = sessions.get(url.searchParams.get("session"));
  if (!s || !s.watchers || !isActive(s) || !safeEqual(url.searchParams.get("key"), s.operatorKey)) {
    ws.close(4004, "Session not found");
    return;
  }

  s.watchers.add(ws);
  s.openedAt ||= new Date(); // the rescue page connected; link previews in chat apps don't get this far
  ws.on("close", () => s.watchers?.delete(ws));
  ws.on("message", (m) => {
    if (String(m) !== "ack") return;
    ws.inFlight = Math.max(0, (ws.inFlight || 1) - 1);
    if (ws.latest) { const d = ws.latest; ws.latest = null; sendFrame(ws, d); }
  });

  if (!s.screencastActive) {
    ws.send("__DEAD__");
  } else {
    // Send a screenshot right away; the first screencast frame can take a moment.
    s.page.screenshot({ encoding: "base64", type: "jpeg", quality: 60 })
      .then((img) => sendFrame(ws, img))
      .catch(() => {});
  }
});

// --- API -----------------------------------------------------------------

// Create a rescue: attach to the agent's browser, start streaming, return the link.
app.post("/sessions", async (req, res) => {
  if (!isAgent(req)) return res.status(401).json({ error: agentError() });

  const { cdp_url, context, target_url, viewport } = req.body || {};
  if (!cdp_url) {
    return res.status(400).json({ error: "cdp_url is required: the browser's CDP endpoint (ws://, wss:// or http://host:port)" });
  }
  let connectOpts;
  try {
    const u = new URL(cdp_url);
    if (u.protocol === "ws:" || u.protocol === "wss:") connectOpts = { browserWSEndpoint: cdp_url };
    else if (u.protocol === "http:" || u.protocol === "https:") connectOpts = { browserURL: cdp_url };
    else throw new Error();
  } catch {
    return res.status(400).json({ error: "cdp_url must be a ws://, wss:// or http(s):// URL" });
  }

  const id = "pilot_" + crypto.randomBytes(8).toString("hex");
  try {
    const browser = await puppeteer.connect({ ...connectOpts, defaultViewport: null });
    const pages = await browser.pages();
    const page = (target_url && pages.find((p) => p.url().includes(target_url))) || pages[0];
    if (!page) {
      browser.disconnect();
      return res.status(400).json({ error: "The browser has no open pages" });
    }
    if (viewport) await page.setViewport(viewport);

    const token = generateToken(id);
    const pilot_url = `${PUBLIC_URL}/pilot/${token}`;
    const session = {
      browser, page,
      status: "PAUSED_NEEDS_HUMAN",
      context: context || null,
      message: null,
      createdAt: new Date(),
      resolvedAt: null,
      trace: [],
      cdp: null,
      watchers: null,
      screencastActive: false,
      operatorKey: crypto.randomBytes(24).toString("hex"),
      viewport: await readViewport(page),
    };
    sessions.set(id, session);
    await startScreencast(session);
    notify({ session_id: id, pilot_url, context }); // fire and forget

    res.json({ session_id: id, pilot_url, page_url: page.url(), streaming: session.screencastActive, expires_in: LINK_TTL_MS / 1000 });
  } catch (e) {
    res.status(502).json({ error: "Could not connect to the browser", detail: e.message });
  }
});

// Status: readable by the agent (polling) and the operator (rescue page heartbeat).
app.get("/sessions/:id", (req, res) => {
  const s = getSessionFor(req, res, (s) => isAgent(req) || isOperator(req, s));
  if (!s) return;

  let alive = true;
  try { alive = !!s.page && !s.page.isClosed() && s.browser.connected; } catch { alive = false; }

  res.json({
    session_id: req.params.id,
    status: alive || !isActive(s) ? s.status : "DEAD",
    context: s.context,
    message: s.message,
    viewport: s.viewport,
    actions: s.trace.length,
    opened: !!s.openedAt,
    created_at: s.createdAt,
    resolved_at: s.resolvedAt,
  });
});

// One-off screenshot: agent any time, operator only while the rescue is open.
app.get("/sessions/:id/screenshot", async (req, res) => {
  const s = getSessionFor(req, res, (s) => isAgent(req) || (isOperator(req, s) && isActive(s)));
  if (!s) return;
  try {
    const screenshot = await s.page.screenshot({ encoding: "base64", type: "jpeg", quality: 70 });
    res.json({ screenshot });
  } catch (e) {
    res.status(500).json({ error: "Screenshot failed", detail: e.message });
  }
});

// Operator input relayed into the page.
app.post("/sessions/:id/act", async (req, res) => {
  const s = requireActiveOperator(req, res);
  if (!s) return;

  const { action, selector, text, url, x, y, toX, toY, steps, key, deltaX, deltaY, modifiers } = req.body || {};
  const page = s.page;
  try {
    switch (action) {
      case "navigate": await page.goto(url, { waitUntil: "load", timeout: 60_000 }); break;
      case "click": await page.click(selector); break;
      case "type": await page.type(selector, text); break;
      case "type_focused": await page.keyboard.type(text); break;
      case "key": await page.keyboard.press(key); break;
      case "click_coords":
        for (const m of modifiers || []) await page.keyboard.down(m);
        await page.mouse.click(x, y);
        for (const m of modifiers || []) await page.keyboard.up(m);
        break;
      case "scroll": {
        // Wheel events only exist at the CDP level.
        const cdp = s.cdp || await page.createCDPSession();
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: x ?? 640, y: y ?? 400, deltaX: deltaX || 0, deltaY: deltaY || 0,
        });
        break;
      }
      case "drag": {
        // Eased movement with jitter, so slider CAPTCHAs see a human-like drag.
        const n = steps || 25;
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let i = 1; i <= n; i++) {
          const ease = 1 - Math.pow(1 - i / n, 2);
          await page.mouse.move(x + (toX - x) * ease, y + (toY - y) * ease);
          await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
        }
        await page.mouse.up();
        break;
      }
      case "screenshot": break;
      default: return res.status(400).json({ error: `Unknown action: ${action}` });
    }
    // Only the screenshot action returns one: the live stream already shows the result, and a
    // screenshot on every tap slowed phones down.
    const screenshot = action === "screenshot" ? await page.screenshot({ encoding: "base64", type: "jpeg", quality: 70 }) : undefined;
    s.viewport = (await readViewport(page)) || s.viewport;
    s.trace.push({ action, at: new Date().toISOString() });
    res.json({ success: true, screenshot, viewport: s.viewport });
  } catch (e) {
    res.status(500).json({ error: "Action failed", detail: e.message });
  }
});

// Operator finishes: { solved: true } (default) or { solved: false, message: "why" }.
app.post("/sessions/:id/resume", async (req, res) => {
  const s = requireActiveOperator(req, res);
  if (!s) return;

  const solved = req.body?.solved !== false;
  s.status = solved ? "RUNNING" : "UNSOLVABLE";
  s.message = typeof req.body?.message === "string" ? req.body.message.slice(0, 1000) : null;
  s.resolvedAt = new Date();
  // The token is kept so the operator's tab can still read the final status;
  // every write path also requires an active rescue, so it can't drive the browser any more.
  await stopScreencast(s);
  const secs = Math.round((s.resolvedAt - s.createdAt) / 1000);
  console.log(`[${req.params.id}] ${solved ? "solved" : "unsolvable"} after ${secs}s, ${s.trace.length} actions`);
  res.json({ status: s.status, solved });
});

// Release the session. Pilot detaches; the agent's browser keeps running.
app.delete("/sessions/:id", async (req, res) => {
  const s = getSessionFor(req, res, (s) => isAgent(req) || isOperator(req, s));
  if (!s) return;
  await stopScreencast(s);
  // No browser.disconnect(): with some providers that can end the agent's own session.
  sessions.delete(req.params.id);
  res.json({ status: "CLOSED" });
});

// --- Pages ---------------------------------------------------------------

app.get("/pilot/:token", (req, res) => {
  const data = verifyToken(req.params.token);
  if (!data) return res.status(403).send("This rescue link is invalid or has expired.");
  const s = sessions.get(data.sessionId);
  if (!s) return res.status(404).send("This rescue has already ended.");
  const params = new URLSearchParams({ session: data.sessionId, key: s.operatorKey, context: s.context || "" });
  res.redirect(`../public/rescue.html?${params}`); // relative, so it also works through a relay
});

app.use("/public", express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => res.json({ name: "pilot", version, docs: "https://github.com/rozetyp/pilot#readme" }));
app.get("/health", (req, res) => res.json({ status: "ok", sessions: sessions.size, uptime: process.uptime() }));
app.get("/favicon.ico", (req, res) => res.status(204).end());

app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON body" });
  console.error(`[error] ${req.method} ${req.path}: ${err.message}`);
  res.status(500).json({ error: "Internal error" });
});

// --- Reaper: drop sessions that were abandoned or whose browser died ------

const reaper = setInterval(async () => {
  for (const [id, s] of sessions) {
    let dead = false;
    try { dead = !s.page || s.page.isClosed() || !s.browser.connected; } catch { dead = true; }
    if (dead || Date.now() - s.createdAt.getTime() > SESSION_TTL_MS) {
      await stopScreencast(s);
      sessions.delete(id);
      console.log(`[${id}] reaped (${dead ? "browser gone" : "expired"})`);
    }
  }
}, 60_000);
reaper.unref();

// --- Start ---------------------------------------------------------------

// Used by `node server.js` and by mcp.js, which runs the server in its own process.
function start(onListening) {
  // A non-local PUBLIC_URL means people elsewhere will use this server: that needs a key.
  if (!API_KEY && !LOCAL_HOSTS.includes(new URL(PUBLIC_URL).hostname)) {
    throw new Error(`PUBLIC_URL is ${PUBLIC_URL} but PILOT_API_KEY is not set, so anyone who reaches that address could start sessions. ` +
      "Set PILOT_API_KEY to a long random string (the SDK takes it as apiKey; the MCP server reads the same variable).");
  }
  return server.listen(PORT, () => {
    console.log(`Pilot ${version} listening on http://localhost:${PORT}`);
    console.log(`  rescue links: ${PUBLIC_URL}/pilot/...`);
    console.log(`  notifications: stdout${WEBHOOK_URL ? " + webhook" : ""}${TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID ? " + telegram" : ""}${NTFY_TOPIC ? " + ntfy" : ""}`);
    if (!API_KEY) console.log("  PILOT_API_KEY not set: only programs on this machine, connecting to localhost directly, can start sessions.");
    if (!process.env.PILOT_SECRET) console.log("  PILOT_SECRET not set: rescue links stop working when the server restarts.");
    onListening?.();
  });
}

if (require.main === module) {
  try { start(); } catch (e) { console.error(e.message); process.exit(1); }
}

// Rescue links made after this call use the new address (mcp.js opens a tunnel on the first rescue).
function setPublicUrl(url) {
  if (!API_KEY) throw new Error("A public address needs PILOT_API_KEY.");
  PUBLIC_URL = url.replace(/\/$/, "");
}

module.exports = { app, server, sessions, start, setPublicUrl, PORT };
