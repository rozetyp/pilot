"""
Pilot plugin for Browser Use: lets the agent ask a human for help.

Registers a `request_human_help` action. When the LLM calls it, Pilot attaches to the
agent's browser, sends a rescue link (console, webhook, Telegram, or your own callback),
and waits. A person opens the link, sees the live page, fixes whatever is blocking
(login, 2FA, CAPTCHA, a confusing dialog), and clicks Done. The agent then continues
in the same browser, and the result tells it what happened.

Browser Use 1.0: actions no longer receive the browser, so pass the same Browser to both.

    from browser_use import Agent, Browser
    from browser_use_plugin import create_pilot_tools

    browser = Browser("chromium")
    agent = Agent("...", browser=browser, tools=create_pilot_tools("http://localhost:3001", browser=browser))
    await agent.run()

Browser Use 0.x:

    agent = Agent(task="...", llm=llm, tools=create_pilot_tools("http://localhost:3001"))

The Pilot server must be able to reach the browser's CDP endpoint, so run it on the same
machine as a local browser, or use a cloud browser with a public wss:// URL.
"""

import asyncio
import logging
import time
from typing import Callable, Optional

import httpx
from browser_use import ActionResult, Tools

try:
    from browser_use import BrowserSession  # Browser Use 0.x
except (ImportError, AttributeError):
    BrowserSession = None  # Browser Use 1.0 removed it

logger = logging.getLogger("pilot")

DESCRIPTION = (
    "Request human help when you are stuck. Use this when you encounter: "
    "CAPTCHAs, login forms requiring real credentials, two-factor authentication, "
    "unexpected modals or popups you cannot dismiss, cookie consent that blocks the page, "
    "or any situation where you have tried multiple approaches and cannot proceed. "
    "Describe clearly what you need the human to do."
)


def create_pilot_tools(
    pilot_url: str = "http://localhost:3001",
    api_key: Optional[str] = None,
    timeout: int = 600,
    poll_interval: float = 1.0,
    on_rescue_url: Optional[Callable] = None,
    tools: Optional[Tools] = None,
    browser=None,
) -> Tools:
    """
    Create Browser Use tools that integrate with a Pilot server.

    Args:
        pilot_url: Base URL of the Pilot server (default http://localhost:3001).
        api_key: Sent as X-API-Key. Only needed if the server sets PILOT_API_KEY.
        timeout: Max seconds to wait for the human (default 600, the lifetime of a rescue link).
        poll_interval: Seconds between status polls (default 1.0).
        on_rescue_url: Optional callback(url, reason), sync or async, called with the rescue
                       link so you can send it anywhere yourself.
        tools: An existing Tools instance to add the action to. A new one is created if omitted.
        browser: Browser Use 1.0 only, and required there: the Browser you pass to Agent(browser=...).

    Returns:
        The Tools instance, to pass as Agent(tools=...).
    """
    tools = tools if tools is not None else Tools()

    def _headers():
        h = {"Content-Type": "application/json"}
        if api_key:
            h["X-API-Key"] = api_key
        return h

    async def rescue(reason: str, cdp_url: Optional[str], current_url: Optional[str]):
        """Run one rescue. Returns (solved, text for the agent)."""
        if not cdp_url:
            return False, (
                "Cannot request human help: the browser session has no CDP endpoint "
                "that Pilot can attach to. With browser-use 1.0, use Browser('chromium'), "
                "Browser(cdp_url=...) or a cloud Browser()."
            )
        session_id = None
        try:
            async with httpx.AsyncClient(timeout=30) as client:
                # One call: the server attaches to the browser, starts streaming,
                # creates the rescue link and sends notifications.
                resp = await client.post(
                    f"{pilot_url}/sessions",
                    json={"cdp_url": cdp_url, "target_url": current_url, "context": reason},
                    headers=_headers(),
                )
                resp.raise_for_status()
                data = resp.json()
                session_id = data["session_id"]
                pilot_rescue_url = data["pilot_url"]

                print(f"\n  Pilot: needs a human: \"{reason}\"")
                print(f"  {pilot_rescue_url}\n")

                # Notify via callback if provided
                if on_rescue_url:
                    try:
                        result = on_rescue_url(pilot_rescue_url, reason)
                        if asyncio.iscoroutine(result):
                            await result
                    except Exception:
                        pass

                # Poll until human resolves or timeout
                deadline = time.monotonic() + timeout
                consecutive_errors = 0

                while time.monotonic() < deadline:
                    await asyncio.sleep(poll_interval)

                    try:
                        resp = await client.get(
                            f"{pilot_url}/sessions/{session_id}",
                            headers=_headers(),
                        )

                        if resp.status_code == 404:
                            return False, "Rescue session was lost. The Pilot server may have restarted."

                        status_data = resp.json()

                        if status_data["status"] == "RUNNING":
                            return True, (
                                f"Human resolved the issue: \"{reason}\". "
                                f"The page may have changed. Take a screenshot to see "
                                f"the current state and continue with your task."
                            )

                        if status_data["status"] == "UNSOLVABLE":
                            return False, (
                                f"The human could not solve: \"{reason}\". "
                                + (f"Their note: {status_data['message']}. " if status_data.get("message") else "")
                                + "Try a different approach or stop."
                            )

                        if status_data["status"] == "DEAD":
                            return False, "Browser connection was lost during human rescue."

                        consecutive_errors = 0

                    except httpx.RequestError:
                        consecutive_errors += 1
                        if consecutive_errors >= 10:
                            return False, "Lost connection to Pilot server."

                # Timeout
                return False, f"Timed out waiting for human help after {timeout}s."

        except Exception as e:
            logger.error(f"Pilot rescue failed: {e}")
            return False, f"Failed to request human help: {str(e)}"
        finally:
            # Every exit, including a cancelled agent run: Pilot lets go of the browser.
            if session_id:
                async with httpx.AsyncClient(timeout=10) as client:
                    await _cleanup(client, pilot_url, session_id, _headers())

    if BrowserSession is not None:  # Browser Use 0.x injects the session into the action

        @tools.action(DESCRIPTION)
        async def request_human_help(reason: str, browser_session: BrowserSession) -> ActionResult:
            try:
                current_url = await browser_session.get_current_page_url()
            except Exception:
                current_url = None
            solved, text = await rescue(reason, _get_cdp_endpoint(browser_session), current_url)
            if solved:
                return ActionResult(extracted_content=text, include_in_memory=True)
            return ActionResult(extracted_content=text, success=False, include_in_memory=True)

    else:  # Browser Use 1.0: actions get only the model's arguments
        if browser is None:
            raise TypeError(
                "Browser Use 1.0: pass the agent's browser, create_pilot_tools(url, browser=browser), "
                "and the same one to Agent(..., browser=browser)."
            )

        @tools.action(DESCRIPTION)
        async def request_human_help(reason: str) -> ActionResult:
            solved, text = await rescue(reason, _cdp_endpoint_v1(browser), await _current_url_v1(browser))
            return ActionResult(extracted_content=text) if solved else ActionResult(error=text)

    return tools


def _get_cdp_endpoint(browser_session: BrowserSession) -> Optional[str]:
    """
    Extract the CDP WebSocket endpoint from a Browser Use BrowserSession.

    Browser Use wraps Playwright Chromium and exposes cdp_url as a property.
    Falls back to probing Playwright internals if that's not available.
    """
    try:
        # Path 1: Browser Use exposes cdp_url directly
        cdp = browser_session.cdp_url
        if cdp:
            return cdp
    except Exception:
        pass

    try:
        # Path 2: Playwright browser ws_endpoint
        page = browser_session.get_current_page()
        if page:
            browser = page.context.browser
            if browser:
                ws = getattr(browser, "ws_endpoint", None)
                if ws:
                    return ws
    except Exception as e:
        logger.debug(f"Could not extract CDP endpoint: {e}")

    return None


def _cdp_endpoint_v1(browser) -> Optional[str]:
    """The CDP address of a Browser Use 1.0 Browser: what its daemon connected to, else the one it was given."""
    env = getattr(browser, "_daemon_env", None) or {}
    return env.get("BU_CDP_WS") or getattr(browser, "cdp_url", None) or getattr(browser, "cloud_cdp_url", None)


async def _current_url_v1(browser) -> Optional[str]:
    """The URL of the tab the 1.0 agent is driving, so Pilot shows that tab. None: Pilot picks the first page."""
    try:
        from browser_use.browser.browser import _daemon_request

        tab = await asyncio.to_thread(_daemon_request, browser.name, {"meta": "current_tab"}, 5)
        return tab.get("url") or None
    except Exception as e:
        logger.debug(f"Could not read the agent's current tab: {e}")
        return None


async def _cleanup(
    client: httpx.AsyncClient, pilot_url: str, session_id: str, headers: dict
):
    """Disconnect Pilot from the browser without closing it."""
    try:
        await client.delete(f"{pilot_url}/sessions/{session_id}", headers=headers)
    except Exception:
        pass
