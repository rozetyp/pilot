"""
Tests browser_use_plugin.py against a real Pilot server and a real Browser Use browser,
without an LLM: the `request_human_help` action is invoked directly and a scripted
"operator" answers through the HTTP API.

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

from browser_use import BrowserSession  # noqa: E402

from browser_use_plugin import create_pilot_tools  # noqa: E402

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


async def main():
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

    browser = BrowserSession(headless=True)
    await browser.start()
    await browser.navigate_to(f"{base}/public/test.html")

    async with httpx.AsyncClient() as client:

        def operator(solved, message=None, text=None):
            async def handle(url, reason):
                sid, token = session_of(url)
                auth = {"Authorization": f"Bearer {token}"}
                if text:
                    await client.post(f"{base}/sessions/{sid}/act", headers=auth,
                                      json={"action": "type", "selector": 'input[placeholder="Type something here..."]', "text": text})
                await client.post(f"{base}/sessions/{sid}/resume", headers=auth,
                                  json={"solved": solved, **({"message": message} if message else {})})
            return handle

        print("solved")
        tools = create_pilot_tools(base, api_key="k", poll_interval=0.3, on_rescue_url=operator(True, text="typed by a human"))
        r = await tools.registry.execute_action("request_human_help", {"reason": "type the code"}, browser_session=browser)
        check("action reports success", r.error is None and r.success is not False, repr(r))
        check("agent is told the human resolved it", "Human resolved" in (r.extracted_content or ""))
        check("result is kept in agent memory", r.include_in_memory is True)
        page = await browser.get_current_page()
        value = await page.evaluate('() => document.querySelector(\'input[placeholder="Type something here..."]\').value')
        check("human's input is in the agent's browser", value == "typed by a human", value)

        print("unsolvable")
        tools = create_pilot_tools(base, api_key="k", poll_interval=0.3, on_rescue_url=operator(False, message="need the SMS code"))
        r = await tools.registry.execute_action("request_human_help", {"reason": "2FA"}, browser_session=browser)
        check("action reports failure", r.success is False, repr(r))
        check("agent receives the human's note", "need the SMS code" in (r.extracted_content or ""), r.extracted_content)

        print("wrong API key")
        tools = create_pilot_tools(base, api_key="wrong", poll_interval=0.3)
        r = await tools.registry.execute_action("request_human_help", {"reason": "x"}, browser_session=browser)
        check("action fails cleanly", r.success is False and "Failed to request human help" in (r.extracted_content or ""), r.extracted_content)

    await browser.kill()
    server.terminate()
    print(f"\n{sum(results)} passed, {len(results) - sum(results)} failed")
    sys.exit(0 if all(results) else 1)


asyncio.run(main())
