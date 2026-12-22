/*
  End-to-end test, no human needed:  npm test

  Runs a real Pilot server, a headless Chrome as the "agent", and a second headless Chrome
  as the "operator" that uses the actual rescue page (clicks the live stream, types through
  the input bar, presses Done). Also checks access control and webhook notifications.
*/
const http = require("http");

// Configure the server before loading it.
process.env.PILOT_API_KEY = "test-key";
process.env.PILOT_SECRET = "test-secret";

let webhookHits = [];
const hook = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => { webhookHits.push(JSON.parse(body)); res.end("ok"); });
});

const launchChrome = require("../examples/launch-chrome");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
function check(name, ok, info = "") {
  ok ? passed++ : failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${!ok && info ? `  (${info})` : ""}`);
}

async function main() {
  await new Promise((r) => hook.listen(0, r));
  process.env.PILOT_WEBHOOK_URL = `http://127.0.0.1:${hook.address().port}/hook`;

  // Rescue links are built from PUBLIC_URL at load time, so pick the port first.
  const port = await new Promise((r) => { const s = http.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
  const BASE = `http://localhost:${port}`;
  process.env.PUBLIC_URL = BASE;
  const { server } = require("../server");
  await new Promise((r) => server.listen(port, r));
  const J = { "Content-Type": "application/json" };
  const KEY = { ...J, "X-API-Key": "test-key" };

  const agentBrowser = await launchChrome({ headless: true });
  const operatorBrowser = await launchChrome({ headless: true });
  const page = await agentBrowser.newPage();
  // Larger than the 1280x800 stream, so the click mapping has to scale.
  await page.setViewport({ width: 1600, height: 1000 });
  await page.goto(`${BASE}/public/test.html`);

  // --- create without/with a bad key ---
  const noKey = await fetch(`${BASE}/sessions`, { method: "POST", headers: J, body: JSON.stringify({ cdp_url: agentBrowser.wsEndpoint() }) });
  check("create without API key is rejected", noKey.status === 401);
  const badUrl = await fetch(`${BASE}/sessions`, { method: "POST", headers: KEY, body: JSON.stringify({ cdp_url: "ftp://x" }) });
  check("create with a non-CDP URL is rejected", badUrl.status === 400);

  console.log("\nrescue: solved through the operator page");
  const pilot = require("../sdk")(BASE, { apiKey: "test-key" });

  // Open a rescue link the way a browser does; the redirect carries the operator key.
  const openLink = async (url) => {
    const loc = (await fetch(url, { redirect: "manual" })).headers.get("location") || "";
    const q = new URL(loc, BASE).searchParams;
    return { sid: q.get("session"), OP: { ...J, Authorization: `Bearer ${q.get("key")}` } };
  };

  const operator = async (url) => {
    const token = url.split("/pilot/")[1];
    const { sid, OP } = await openLink(url);
    const S = (p = "") => `${BASE}/sessions/${sid}${p}`;

    check("status hidden from callers without key or token", (await fetch(S())).status === 404);
    check("screenshot hidden from anonymous callers", (await fetch(S("/screenshot"))).status === 404);
    check("anonymous input is rejected", (await fetch(S("/act"), { method: "POST", headers: J, body: '{"action":"screenshot"}' })).status === 404);
    check("anonymous release is rejected", (await fetch(S(), { method: "DELETE" })).status === 404);
    check("agent key can read status", (await fetch(S(), { headers: KEY })).status === 200);
    check("the link itself can't drive the browser", (await fetch(S("/act"), { method: "POST", headers: { ...J, Authorization: `Bearer ${token}` }, body: '{"action":"screenshot"}' })).status === 404);
    const past = `${sid}|${Date.now() - 1000}`;
    const sig = require("crypto").createHmac("sha256", "test-secret").update(past).digest("hex");
    check("an expired link can't be opened", (await fetch(`${BASE}/pilot/${Buffer.from(`${past}|${sig}`).toString("base64url")}`, { redirect: "manual" })).status === 403);
    check("operator key can read status", (await fetch(S(), { headers: OP })).status === 200);

    const ui = await (await operatorBrowser.newPage());
    await ui.setViewport({ width: 1200, height: 900 });
    const uiErrors = [];
    ui.on("pageerror", (e) => uiErrors.push(e.message));
    await ui.goto(url);

    let streaming = false;
    for (let i = 0; i < 40 && !streaming; i++) {
      streaming = await ui.evaluate(() => document.getElementById("screen").naturalWidth > 0);
      if (!streaming) await sleep(250);
    }
    check("live stream reaches the operator page", streaming);
    await sleep(500); // first heartbeat delivers the page viewport

    // Click a checkbox *through the stream image*, at the spot where it is on the agent's page.
    const target = await page.evaluate(() => {
      const box = [...document.querySelectorAll("label")].find((l) => l.textContent.includes("I agree to the terms")).querySelector("input");
      box.scrollIntoView({ block: "center" });
      const r = box.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, vw: innerWidth, vh: innerHeight };
    });
    await sleep(800); // let a new frame arrive after the scroll
    const overlay = await ui.$eval("#overlay", (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; });
    await ui.mouse.click(overlay.left + (target.x / target.vw) * overlay.width, overlay.top + (target.y / target.vh) * overlay.height);
    await sleep(1200);
    check("click on the stream lands on the right element", await page.evaluate(() =>
      [...document.querySelectorAll("label")].find((l) => l.textContent.includes("I agree to the terms")).querySelector("input").checked));

    // Focus the first text field, then type through the operator's input bar.
    await page.evaluate(() => document.querySelector('input[placeholder="Type something here..."]').focus());
    await ui.type("#typeInput", "hello from the operator");
    await ui.click(".btn-send");
    await sleep(1200);

    await ui.click("#doneBtn");
    await sleep(1000);
    check("operator page shows the end screen", (await ui.$eval("#endMsg", (e) => e.textContent)) === "Solved");
    check("operator page had no script errors", uiErrors.length === 0, uiErrors.join("; "));

    check("input after Done is refused", [404, 409].includes((await fetch(S("/act"), { method: "POST", headers: OP, body: '{"action":"screenshot"}' })).status));
    check("Done can't be pressed twice", [404, 409].includes((await fetch(S("/resume"), { method: "POST", headers: OP, body: "{}" })).status));
    await ui.close();
  };

  const result = await pilot.rescue(page, "Tick the terms box and say hello", { quiet: true, timeout: 60_000, onRescueUrl: (u) => { operator(u).catch((e) => check("operator script", false, e.message)); } });
  await sleep(300);
  check("rescue() resolves solved", result.solved === true, JSON.stringify(result));
  check("solved result carries the page URL", result.page_url === page.url(), result.page_url);
  check("text typed by the operator is in the agent's page", (await page.$eval('input[placeholder="Type something here..."]', (e) => e.value)) === "hello from the operator");
  check("session released after rescue()", (await fetch(`${BASE}/sessions/${result.session_id}`, { headers: KEY })).status === 404);
  check("webhook received the rescue link", webhookHits.some((h) => h.pilot_url === result.pilot_url && h.text.includes("Tick the terms box")));

  console.log("\nrescue: marked unsolvable with a note");
  const r2 = await pilot.rescue(page, "Needs a password", {
    quiet: true, timeout: 20_000,
    onRescueUrl: async (u) => {
      const { sid, OP } = await openLink(u);
      await page.evaluate(() => { location.hash = "moved"; }); // the page moves during the rescue
      await fetch(`${BASE}/sessions/${sid}/resume`, { method: "POST", headers: OP, body: JSON.stringify({ solved: false, message: "no credentials" }) });
    },
  });
  check("rescue() reports unsolvable with the operator's note", r2.error === "unsolvable" && r2.message === "no credentials", JSON.stringify(r2));
  check("unsolvable result carries the page URL at the end", r2.page_url === page.url() && r2.page_url.endsWith("#moved"), r2.page_url);

  console.log("\nrescue: times out");
  const r3 = await pilot.rescue(page, "Nobody answers", { quiet: true, timeout: 1500, poll: 200 });
  check("rescue() returns timeout", r3.error === "timeout", JSON.stringify(r3));
  check("timeout says nobody opened the link, and where the page was", r3.opened === false && r3.page_url === page.url() && r3.page_url.startsWith("http"), JSON.stringify(r3));
  const r3b = await pilot.rescue(page, "Opened, never finished", { quiet: true, timeout: 3000, poll: 200, onRescueUrl: async (u) => {
    const { sid, OP } = await openLink(u);
    const ws = new (require("ws"))(`${BASE.replace("http", "ws")}/ws?session=${sid}&key=${OP.Authorization.slice(7)}`);
    ws.on("error", () => {});
    setTimeout(() => ws.close(), 2500);
  } });
  check("timeout says the link was opened when someone opened it", r3b.error === "timeout" && r3b.opened === true, JSON.stringify(r3b));

  console.log("\nrescue: http://host:port CDP address (the Playwright path)");
  // Same browser, addressed the way a --remote-debugging-port browser is.
  const wsUrl = new URL(agentBrowser.wsEndpoint());
  const r4 = await pilot.rescue({ url: () => page.url() }, "http address", {
    quiet: true, timeout: 20_000, cdpUrl: `http://${wsUrl.host}`,
    onRescueUrl: async (u) => {
      const { sid, OP } = await openLink(u);
      await fetch(`${BASE}/sessions/${sid}/resume`, { method: "POST", headers: OP, body: "{}" });
    },
  });
  check("rescue() works with an http:// CDP address and no Puppeteer page", r4.solved === true, JSON.stringify(r4));
  const r5 = await pilot.rescue({ url: () => "about:blank" }, "no endpoint", { quiet: true });
  check("rescue() explains a missing CDP endpoint", r5.error === "no_cdp_endpoint" && /cdpUrl/.test(r5.detail) && r5.page_url === "about:blank");

  await agentBrowser.close();
  await operatorBrowser.close();
  server.close();
  hook.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
