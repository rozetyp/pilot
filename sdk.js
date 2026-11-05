/*
  Pilot SDK: pause an automated browser, get a human to fix it, carry on.

    const pilot = require("./sdk")("http://localhost:3001");
    const result = await pilot.rescue(page, "Log in with the test account");
    if (!result.solved) console.log(result.error, result.message);

  Works with:
    - Puppeteer: the CDP endpoint is read from page.browser().wsEndpoint().
    - Playwright (Chromium) and anything else: pass { cdpUrl } explicitly, e.g. launch Chromium
      with --remote-debugging-port=9222 and use "http://127.0.0.1:9222".

  The Pilot server must be able to reach that endpoint. For a browser on your laptop, run the
  server on the same machine; for a cloud browser, use the wss:// URL the provider gives you.

  Single file, no dependencies, Node 18+ (uses global fetch).
*/

module.exports = function createPilot(baseUrl = "http://localhost:3001", { apiKey } = {}) {
  baseUrl = baseUrl.replace(/\/$/, "");
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["X-API-Key"] = apiKey;

  // Puppeteer exposes the browser's CDP endpoint; Playwright does not.
  function detectCdpUrl(page) {
    try {
      if (typeof page.browser === "function") {
        const browser = page.browser();
        if (browser && typeof browser.wsEndpoint === "function") return browser.wsEndpoint();
      }
    } catch {}
    return null;
  }

  /**
   * Hand the page to a human and wait until they are done.
   *
   * @param page     Puppeteer or Playwright page
   * @param context  What the human should do, shown on the rescue page and in notifications
   * @param opts.cdpUrl       CDP endpoint (ws://, wss:// or http://host:port). Required for Playwright.
   * @param opts.timeout      Max wait in ms (default 10 minutes, the lifetime of a rescue link)
   * @param opts.poll         Status poll interval in ms (default 1000)
   * @param opts.onRescueUrl  async (url, context) => {} to send the link somewhere yourself
   * @param opts.quiet        Don't print the link to the console
   *
   * Resolves to { solved, session_id, pilot_url, error?, message?, detail? }, never throws.
   * error is one of: "no_cdp_endpoint" | "session_create_failed" | "unsolvable" | "browser_died" |
   *                  "session_lost" | "timeout" | "server_unreachable" | "unexpected"
   * message is the human's note when they mark it unsolvable.
   */
  async function rescue(page, context, { cdpUrl, timeout = 600_000, poll = 1000, onRescueUrl, quiet = false } = {}) {
    let session_id, pilot_url;
    try {
      const cdp_url = cdpUrl || detectCdpUrl(page);
      if (!cdp_url) {
        return {
          solved: false,
          error: "no_cdp_endpoint",
          detail: "Could not find the browser's CDP endpoint. With Playwright, launch Chromium with " +
                  "--remote-debugging-port=9222 and call rescue(page, context, { cdpUrl: 'http://127.0.0.1:9222' }).",
        };
      }

      const createRes = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ cdp_url, target_url: page.url(), context }),
      });
      if (!createRes.ok) {
        const detail = await createRes.json().catch(() => ({}));
        return { solved: false, error: "session_create_failed", detail };
      }
      ({ session_id, pilot_url } = await createRes.json());

      if (!quiet) console.log(`\n  Pilot: needs a human: "${context}"\n  ${pilot_url}\n`);
      if (onRescueUrl) {
        try { await onRescueUrl(pilot_url, context); } catch {}
      }

      const deadline = Date.now() + timeout;
      let errors = 0;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, poll));
        let data;
        try {
          const res = await fetch(`${baseUrl}/sessions/${session_id}`, { headers });
          if (res.status === 404) return { solved: false, session_id, pilot_url, error: "session_lost" };
          data = await res.json();
          errors = 0;
        } catch {
          if (++errors >= 10) return { solved: false, session_id, pilot_url, error: "server_unreachable" };
          continue;
        }
        if (data.status === "RUNNING") {
          await release(session_id);
          return { solved: true, session_id, pilot_url };
        }
        if (data.status === "UNSOLVABLE") {
          await release(session_id);
          return { solved: false, session_id, pilot_url, error: "unsolvable", message: data.message || null };
        }
        if (data.status === "DEAD") {
          await release(session_id);
          return { solved: false, session_id, pilot_url, error: "browser_died" };
        }
      }
      await release(session_id);
      return { solved: false, session_id, pilot_url, error: "timeout" };
    } catch (e) {
      if (session_id) await release(session_id);
      return { solved: false, session_id, pilot_url, error: "unexpected", detail: e.message };
    }
  }

  async function release(session_id) {
    try { await fetch(`${baseUrl}/sessions/${session_id}`, { method: "DELETE", headers }); } catch {}
  }

  return { rescue };
};
