"""
Tests browser_use_plugin.py against a real Pilot server and a real Browser Use browser,
without an LLM: the `request_human_help` action is invoked directly and a scripted
"operator" answers through the HTTP API. Works with Browser Use 1.0 and 0.x, whichever
is installed.

    pip install browser-use httpx
    python test/test_browser_use_plugin.py
"""

import asyncio
import os
import socket
import subprocess
import sys
import time
from urllib.parse import parse_qs, urlparse

import httpx

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, ROOT)

import browser_use_plugin  # noqa: E402
from browser_use_plugin import create_pilot_tools  # noqa: E402

V1 = browser_use_plugin.BrowserSession is None
FIELD = 'document.querySelector(\'input[placeholder="Type something here..."]\').value'

results = []


def check(name, ok, info=""):
    results.append(ok)
    print(f"  {'ok  ' if ok else 'FAIL'}  {name}" + (f"  ({info})" if not ok and info else ""))


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def session_of(url):
    # Open the link like a browser would; the redirect carries the operator key.
    q = parse_qs(urlparse(httpx.get(url, follow_redirects=False).headers["location"]).query)
    return q["session"][0], q["key"][0]


# --- The two Browser Use versions: start a browser, call the action, read the page ---

async def start_browser(url):
    if V1:
        from browser_use import Browser
        from browser_use.browser.browser import _daemon_cdp, _daemon_request

        browser = Browser("chromium", headless=True)
        await browser.start()
        tab = _daemon_request(browser.name, {"meta": "session"})["session_id"]
        _daemon_cdp(browser.name, "Page.navigate", session_id=tab, url=url)
        await asyncio.sleep(1)
        return browser
    from browser_use import BrowserSession

    browser = BrowserSession(headless=True)
    await browser.start()
    await browser.navigate_to(url)
    return browser


def make_tools(browser, **kw):
    return create_pilot_tools(browser=browser, **kw) if V1 else create_pilot_tools(**kw)


async def call_action(tools, browser, reason):
    if V1:
        return await tools.functions[0].function(reason=reason)
    return await tools.registry.execute_action("request_human_help", {"reason": reason}, browser_session=browser)


def failed(r):
    return r.error is not None if V1 else r.success is False


async def read_field(browser):
    if V1:
        from browser_use.browser.browser import _daemon_cdp, _daemon_request

        tab = _daemon_request(browser.name, {"meta": "session"})["session_id"]
        r = _daemon_cdp(browser.name, "Runtime.evaluate", session_id=tab, expression=FIELD, returnByValue=True)
        return r["result"].get("value")
    page = await browser.get_current_page()
    return await page.evaluate(f"() => {FIELD}")


async def stop_browser(browser):
    await (browser.stop() if V1 else browser.kill())


async def main():
    print(f"Browser Use {'1.0' if V1 else '0.x'}")
    port = free_port()
    base = f"http://localhost:{port}"
    env = {**os.environ, "PORT": str(port), "PUBLIC_URL": base, "PILOT_API_KEY": "k"}
    server = subprocess.Popen(["node", "server.js"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL)
    for _ in range(50):
        try:
            httpx.get(f"{base}/health")
            break
        except httpx.HTTPError:
            time.sleep(0.1)

    browser = await start_browser(f"{base}/public/test.html")

    async with httpx.AsyncClient() as client:

        def operator(solved, message=None, text=None):
            async def handle(url, reason):
                sid, key = session_of(url)
                auth = {"Authorization": f"Bearer {key}"}
                if text:
                    await client.post(f"{base}/sessions/{sid}/act", headers=auth,
                                      json={"action": "type", "selector": 'input[placeholder="Type something here..."]', "text": text})
                await client.post(f"{base}/sessions/{sid}/resume", headers=auth,
                                  json={"solved": solved, **({"message": message} if message else {})})
            return handle

        print("solved")
        tools = make_tools(browser, pilot_url=base, api_key="k", poll_interval=0.3, on_rescue_url=operator(True, text="typed by a human"))
        r = await call_action(tools, browser, "type the code")
        check("action reports success", r.error is None and not failed(r), repr(r))
        check("agent is told the human resolved it", "Human resolved" in (r.extracted_content or ""))
        if not V1:  # 1.0 keeps every action result in the conversation
            check("result is kept in agent memory", r.include_in_memory is True)
        value = await read_field(browser)
        check("human's input is in the agent's browser", value == "typed by a human", value)

        print("unsolvable")
        tools = make_tools(browser, pilot_url=base, api_key="k", poll_interval=0.3, on_rescue_url=operator(False, message="need the SMS code"))
        r = await call_action(tools, browser, "2FA")
        note = r.error if V1 else r.extracted_content
        check("action reports failure", failed(r), repr(r))
        check("agent receives the human's note", "need the SMS code" in (note or ""), note)

        print("wrong API key")
        tools = make_tools(browser, pilot_url=base, api_key="wrong", poll_interval=0.3)
        r = await call_action(tools, browser, "x")
        note = r.error if V1 else r.extracted_content
        check("action fails cleanly", failed(r) and "Failed to request human help" in (note or ""), note)

        if V1:
            print("setup")
            try:
                create_pilot_tools(base)
                check("1.0 without browser= explains itself", False)
            except TypeError as e:
                check("1.0 without browser= explains itself", "browser=browser" in str(e))

    await stop_browser(browser)
    server.terminate()
    print(f"\n{sum(results)} passed, {len(results) - sum(results)} failed")
    sys.exit(0 if all(results) else 1)


asyncio.run(main())
