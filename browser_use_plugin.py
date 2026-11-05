"""
Pilot plugin for Browser Use: lets the agent ask a human for help.

Registers a `request_human_help` action. When the LLM calls it, Pilot attaches to the
agent's browser, sends a rescue link (console, webhook, Telegram, or your own callback),
and waits. A person opens the link, sees the live page, fixes whatever is blocking
(login, 2FA, CAPTCHA, a confusing dialog), and clicks Done. The agent then continues
in the same browser, and the result tells it what happened.

    from browser_use import Agent, ChatOpenAI
    from browser_use_plugin import create_pilot_tools

    agent = Agent(
        task="...",
        llm=ChatOpenAI(model="gpt-4.1"),
        tools=create_pilot_tools("http://localhost:3001"),
    )
    await agent.run()

The Pilot server must be able to reach the browser's CDP endpoint, so run it on the same
machine as a local browser, or point the agent at a cloud browser with a public wss:// URL.
"""

import asyncio
import logging
import time
from typing import Callable, Optional

import httpx
from browser_use import ActionResult, BrowserSession, Tools

logger = logging.getLogger("pilot")


def create_pilot_tools(
    pilot_url: str = "http://localhost:3001",
    api_key: Optional[str] = None,
    timeout: int = 600,
    poll_interval: float = 1.0,
    on_rescue_url: Optional[Callable] = None,
    tools: Optional[Tools] = None,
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

    Returns:
        The Tools instance, to pass as Agent(tools=...).
    """
    tools = tools if tools is not None else Tools()

    def _headers():
        h = {"Content-Type": "application/json"}
        if api_key:
            h["X-API-Key"] = api_key
        return h

    @tools.action(
        "Request human help when you are stuck. Use this when you encounter: "
        "CAPTCHAs, login forms requiring real credentials, two-factor authentication, "
        "unexpected modals or popups you cannot dismiss, cookie consent that blocks the page, "
        "or any situation where you have tried multiple approaches and cannot proceed. "
        "Describe clearly what you need the human to do."
    )
    async def request_human_help(
        reason: str,
        browser_session: BrowserSession,
    ) -> ActionResult:
        session_id = None

        try:
            cdp_url = _get_cdp_endpoint(browser_session)
            if not cdp_url:
                return ActionResult(
                    extracted_content=(
                        "Cannot request human help: the browser session has no CDP endpoint "
                        "that Pilot can attach to."
                    ),
                    success=False,
                    include_in_memory=True,
                )

            current_url = await browser_session.get_current_page_url()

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
                            return ActionResult(
                                extracted_content="Rescue session was lost. The Pilot server may have restarted.",
                                success=False,
                                include_in_memory=True,
                            )

                        status_data = resp.json()

                        if status_data["status"] == "RUNNING":
                            await _cleanup(client, pilot_url, session_id, _headers())
                            return ActionResult(
                                extracted_content=(
                                    f"Human resolved the issue: \"{reason}\". "
                                    f"The page may have changed. Take a screenshot to see "
                                    f"the current state and continue with your task."
                                ),
                                include_in_memory=True,
                            )

                        if status_data["status"] == "UNSOLVABLE":
                            await _cleanup(client, pilot_url, session_id, _headers())
                            return ActionResult(
                                extracted_content=(
                                    f"The human could not solve: \"{reason}\". "
                                    + (f"Their note: {status_data['message']}. " if status_data.get("message") else "")
                                    + "Try a different approach or stop."
                                ),
                                success=False,
                                include_in_memory=True,
                            )

                        if status_data["status"] == "DEAD":
                            await _cleanup(client, pilot_url, session_id, _headers())
                            return ActionResult(
                                extracted_content="Browser connection was lost during human rescue.",
                                success=False,
                                include_in_memory=True,
                            )

                        consecutive_errors = 0

                    except httpx.RequestError:
                        consecutive_errors += 1
                        if consecutive_errors >= 10:
                            return ActionResult(
                                extracted_content="Lost connection to Pilot server.",
                                success=False,
                                include_in_memory=True,
                            )

                # Timeout
                await _cleanup(client, pilot_url, session_id, _headers())
                return ActionResult(
                    extracted_content=f"Timed out waiting for human help after {timeout}s.",
                    success=False,
                    include_in_memory=True,
                )

        except Exception as e:
            logger.error(f"Pilot rescue failed: {e}")
            if session_id:
                try:
                    async with httpx.AsyncClient(timeout=10) as client:
                        await _cleanup(client, pilot_url, session_id, _headers())
                except Exception:
                    pass
            return ActionResult(
                extracted_content=f"Failed to request human help: {str(e)}",
                success=False,
                include_in_memory=True,
            )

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


async def _cleanup(
    client: httpx.AsyncClient, pilot_url: str, session_id: str, headers: dict
):
    """Disconnect Pilot from the browser without closing it."""
    try:
        await client.delete(f"{pilot_url}/sessions/{session_id}", headers=headers)
    except Exception:
        pass
