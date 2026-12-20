# Pilot

**Human in the loop for AI browser agents.** When your Playwright, Puppeteer or Browser Use agent gets stuck on a login, a 2FA code or a CAPTCHA, Pilot sends a live link to someone on your team. They fix the page from their phone or laptop, press Done, and the agent carries on in the same browser with everything they did still in place.

```js
const result = await pilot.rescue(page, "Log in with the ops account and approve the 2FA prompt");
if (result.solved) {
  // same page, now logged in
}
```

![The rescue page: a live view of the agent's browser with the task at the top, an input bar, and Done / Can't solve buttons](demo-screenshot.png)

[Animated walkthrough](https://rozetyp.github.io/pilot/demo.html) of the whole flow.

It's for the moments only a person can handle: a login that needs real credentials, an SMS or authenticator code, a CAPTCHA your solver can't do, a consent wall, a page layout your agent has never seen. Pilot works with Puppeteer, Playwright and [Browser Use](https://github.com/browser-use/browser-use), with a local Chrome or a cloud browser, and the link can go to the console, Slack, Discord, Telegram or your own code.

It runs on your server and sends the link to your people, so passwords and codes stay on your side and never pass through the model's prompt. MIT licensed. Prefer not to run a server? [We can host it](https://pilotapp.dev/hosted).

## Try it in a minute

```bash
git clone https://github.com/rozetyp/pilot && cd pilot
npm install
npm run demo
```

The demo starts a Pilot server, opens a test page in a headless Chrome, and prints a rescue link. Open it, do what it asks, press **Done**, and the script prints what it now sees on the page.

Needs Node 18+ and Google Chrome. If you don't have Chrome, run `npx puppeteer browsers install chrome` first (npm 11 skips that download by default).

## How it works

```
your script                    Pilot server                        a person
───────────                    ────────────                        ────────
rescue(page, "...")  ──────▶  attaches to the browser over CDP
                               starts a live screencast
                               sends the link  ─────────────────▶  opens it, sees the page live
                               relays clicks, keys, scroll, drag ◀─  fixes the problem
waits (polls status)           marks it solved  ◀─────────────────   presses Done
returns { solved: true } ◀───  detaches; your browser keeps running
```

Pilot never launches or closes your browser. It attaches to the one you already have through the Chrome DevTools Protocol (CDP), so cookies, the logged-in session and the page state all stay where your script expects them.

The server must be able to reach the browser's CDP address. For a Chrome on your laptop, run the server on the same machine; for a cloud browser, use the `wss://` URL the provider gives you.

## Use it

Start the server (`npm start`, port 3001), then copy `sdk.js` into your project or require it from this repo. It's a single file with no dependencies.

### Puppeteer

The SDK reads the CDP address from the page, so this is all you need, whether the browser is local (`puppeteer.launch`) or remote (`puppeteer.connect`).

```js
const pilot = require("./sdk")("http://localhost:3001");

const result = await pilot.rescue(page, "Solve the CAPTCHA");
if (!result.solved) console.log(result.error, result.message);
```

### Playwright

Playwright doesn't expose the CDP address, so launch Chromium with a debugging port and pass it in. Full example: [examples/playwright.js](examples/playwright.js).

```js
const browser = await chromium.launch({ args: ["--remote-debugging-port=9222"] });
// ...
const result = await pilot.rescue(page, "Log in", { cdpUrl: "http://127.0.0.1:9222" });
```

The same `cdpUrl` option works for anything else that speaks CDP: a cloud browser's `wss://` URL, or a Chrome started by hand with `--remote-debugging-port`.

### Browser Use (Python)

[`browser_use_plugin.py`](browser_use_plugin.py) adds a `request_human_help` action that the agent calls by itself when it's stuck. The result tells the agent whether the human solved it, or their note if they couldn't. Tested with browser-use 1.0 and 0.13.

```python
from browser_use import Agent, Browser, ChatOpenAI
from browser_use_plugin import create_pilot_tools

browser = Browser("chromium")
agent = Agent(
    task="...",
    llm=ChatOpenAI(model="gpt-4.1-mini"),
    browser=browser,
    tools=create_pilot_tools("http://localhost:3001", browser=browser),
)
```

This is browser-use 1.0: actions no longer receive the browser, so pass the same `Browser` to both. It works with `Browser("chromium")`, `Browser(cdp_url=...)` and cloud browsers, not `Browser("chrome")`. On 0.x, call `create_pilot_tools(url)` without `browser=` and set up the browser as before.

LLMs often try CAPTCHAs and logins themselves before asking. [examples/browser_use_agent.py](examples/browser_use_agent.py) shows a system-prompt line that makes the agent hand over straight away.

### Anything else

It's plain HTTP. Create a rescue, poll until it's no longer `PAUSED_NEEDS_HUMAN`, then release it:

```bash
curl -s localhost:3001/sessions -H 'Content-Type: application/json' \
  -d '{"cdp_url": "http://127.0.0.1:9222", "context": "Accept the cookie banner"}'
# {"session_id":"pilot_...","pilot_url":"http://localhost:3001/pilot/...","streaming":true,"expires_in":600}

curl -s localhost:3001/sessions/pilot_...          # {"status":"PAUSED_NEEDS_HUMAN", ...} until the human finishes
curl -s -X DELETE localhost:3001/sessions/pilot_...
```

## What rescue() returns

```js
{ solved: true, session_id, pilot_url }
{ solved: false, error: "unsolvable", message: "need the SMS code" }   // the human pressed "Can't solve"
```

`error` is one of `unsolvable`, `timeout`, `browser_died`, `session_lost`, `server_unreachable`, `no_cdp_endpoint`, `session_create_failed` or `unexpected`. `rescue()` never throws.

Options: `cdpUrl`, `timeout` (ms, default 10 minutes), `poll` (ms, default 1000), `onRescueUrl(url, context)` to send the link somewhere yourself, and `quiet` to stop it printing the link.

## What the person can do

The rescue page works on desktop and phone. It shows the page live, with the task at the top, and lets the person:

- click, scroll, and Ctrl/Shift-click (Cmd is sent as Ctrl)
- type straight into the page with a keyboard (Tab, Enter, Escape, Backspace, Delete, the arrow keys, Home, End and paging keys are forwarded), or use the input bar on a phone, which types text
- drag, for slider CAPTCHAs (the movement is eased with jitter so it looks human)
- go to a URL with the navigation bar
- press **Done**, or **Can't solve** with a note that is passed back to your script

## Getting the link to someone

The link is always printed to the server log and, unless you pass `quiet: true`, to your script's console. To send it further:

| Where | How |
|---|---|
| Slack or Discord | Set `PILOT_WEBHOOK_URL` to an incoming-webhook URL. The JSON body has `text` (Slack) and `content` (Discord), plus `pilot_url`, `context` and `session_id` for your own receivers. |
| Telegram | Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. |
| Anything else | Pass `onRescueUrl` to `rescue()`, or `on_rescue_url` to the Browser Use plugin. |

## Configuration

All optional.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3001` | Server port. |
| `PUBLIC_URL` | `http://localhost:$PORT` | Base of the rescue links. Set it when the person opening the link isn't on the same machine. |
| `PILOT_API_KEY` | none | If set, creating and reading sessions needs an `X-API-Key` header with this value. Without it, only programs on the same machine connecting to localhost directly can (not from Docker or another machine), and the server won't start with a `PUBLIC_URL` other than localhost. |
| `PILOT_SECRET` | random per start | Signs rescue links. Open rescues end at a restart either way, so you rarely need it. |
| `PILOT_WEBHOOK_URL` | none | Where to POST each rescue link (Slack, Discord, or your own endpoint). |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | none | Send each rescue link to a Telegram chat. |

To open links from a phone or from another network, put the server behind HTTPS (any reverse proxy, or a tunnel such as `cloudflared` or `ngrok`), set `PUBLIC_URL` to that address, and set `PILOT_API_KEY`.

## Security

- **Rescue links** are HMAC-signed and can be opened for 10 minutes. Opening one gives the rescue page a separate key for that session, which controls the tab until the person presses Done or "Can't solve", your agent gives up (the SDK's timeout closes the session), or the server drops the session after 30 minutes. After 10 minutes the link itself is useless, including for direct API calls. Within those 10 minutes it isn't single-use or tied to a device, so send it to a private channel.
- **Sessions are private.** Only your agent and whoever opened that session's link can see or touch a session; to anyone else a session ID doesn't exist.
- **After a rescue ends, the link can no longer drive or see the browser.** Input, screenshots and the live stream are refused; the link can still read the final status.
- **Pilot can connect to any address it's given**, including private ones; that's what makes local browsers work. Without `PILOT_API_KEY`, only programs on the same machine connecting to localhost directly can start sessions: other machines, web pages that point a domain at your machine, and requests a proxy or tunnel marks as forwarded are refused. Pilot can't recognize every proxy, so set a key before anyone else can reach the server.

## Limitations

- Sessions live in memory: restarting the server ends any open rescue.
- Pilot follows the tab that was open when `rescue()` was called. If the site opens a new tab, use the navigation bar instead.
- Browserless allows one CDP client at a time. Pilot's connection can drop your script's, so on Browserless call `rescue()` and let it finish before using the page again.
- A person driving an automated browser is still using that browser's fingerprint and IP, so the strictest bot checks may block them too.
- The stream is a JPEG screencast, capped at 1280x800 and usually a few frames per second. It's fine for forms and CAPTCHAs, not for video.

## Hosted version

Prefer not to run a server? We host Pilot at [pilotapp.dev](https://pilotapp.dev/hosted): the same rescue mechanism, and our team takes the rescues your people don't.

| | This repo (self-hosted) | pilotapp.dev (hosted) |
|---|---|---|
| Who solves the problem | You or your team | Your people first, then our team for the rescues they don't take |
| Which browsers | Anything your server can reach, including Chrome on your laptop | Cloud browsers with a public CDP URL (Browserbase, Browserless and similar); it can't reach your localhost |
| Where the link goes | Console, webhook, Telegram, or your own code | Our team, and your own code |
| Accounts and cost | None, free, MIT | API key; 10 free rescues, then $49 for 50, charged only when solved |
| Response times | Up to your team | We're a small crew, so not guaranteed, but we take each rescue as fast as we can |
| Who runs the server | You | Pilot |

The SDK and the Browser Use plugin work with both: point them at `https://pilotapp.dev` and pass your API key.

## API reference

| Method | Path | Who can call | What it does |
|---|---|---|---|
| `POST` | `/sessions` | agent | Start a rescue: `{ cdp_url, context?, target_url?, viewport? }` returns `{ session_id, pilot_url, streaming, expires_in }` |
| `GET` | `/sessions/:id` | agent or link holder | `{ status, context, message, viewport, actions, created_at, resolved_at }` |
| `GET` | `/sessions/:id/screenshot` | agent, or link holder while open | One JPEG frame as base64 |
| `POST` | `/sessions/:id/act` | link holder while open | One input action (below) |
| `POST` | `/sessions/:id/resume` | link holder while open | Finish: `{ solved: true }` or `{ solved: false, message }` |
| `DELETE` | `/sessions/:id` | agent or link holder | Release the session; the browser keeps running |
| `GET` | `/pilot/:token` | anyone with the link | The rescue page, while the link is valid |
| `GET` | `/health` | anyone | `{ status, sessions, uptime }` |

"Agent" means a request with the `X-API-Key` header when `PILOT_API_KEY` is set, otherwise a request made directly to localhost from the same machine. "Link holder" means `Authorization: Bearer <key>`, where the key is what opening the rescue link hands the page (the `key` in the rescue page's address).

`cdp_url` can be `ws://`, `wss://`, or `http://host:port` (the browser's debugging address). `target_url` picks which tab to use if there are several.

**Status** is `PAUSED_NEEDS_HUMAN` while waiting, then `RUNNING` (solved), `UNSOLVABLE`, or `DEAD` (the browser went away).

**Actions** for `/act`: `click_coords {x, y, modifiers?}`, `click {selector}`, `type {selector, text}`, `type_focused {text}`, `key {key}`, `scroll {x, y, deltaX, deltaY}`, `drag {x, y, toX, toY, steps?}`, `navigate {url}`, `screenshot`. Each returns a fresh screenshot.

## Development

```bash
npm test                                        # end to end, no human needed (about 15 seconds)
python test/test_browser_use_plugin.py          # the Browser Use plugin, no LLM needed
```

`npm test` runs a real server, a headless Chrome as the agent, and a second headless Chrome that uses the actual rescue page as the person would: it clicks through the live stream, types, and presses Done. It also checks access control, the "Can't solve" note, timeouts, the `http://` CDP path and webhooks.

The server is [server.js](server.js) (Express, `ws` and `puppeteer-core`), and the rescue page is [public/rescue.html](public/rescue.html). There's no build step.

## License

MIT
