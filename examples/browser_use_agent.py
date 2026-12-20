"""
Pilot with Browser Use: the agent asks for a human when it is stuck.

    pip install browser-use httpx
    npm start                                   # Pilot server, in another terminal
    OPENAI_API_KEY=... python examples/browser_use_agent.py

Run it from the repo root so `browser_use_plugin.py` is importable, or copy that file
into your project.
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from browser_use import Agent, Browser, ChatOpenAI  # noqa: E402

from browser_use_plugin import create_pilot_tools  # noqa: E402

PILOT_URL = os.environ.get("PILOT_URL", "http://localhost:3001")


async def main():
    browser = Browser("chromium", headless=True)
    agent = Agent(
        task=(
            f"Open {PILOT_URL}/public/test.html and fill in the one-time code field. "
            "You don't know the code: use request_human_help to ask a human for it, "
            "then report what the field contains."
        ),
        llm=ChatOpenAI(model="gpt-4.1-mini"),
        browser=browser,
        tools=create_pilot_tools(PILOT_URL, browser=browser),  # browser-use 0.x: create_pilot_tools(PILOT_URL)
        # LLMs tend to try CAPTCHAs and logins themselves; say when to hand over.
        extend_system_message=(
            "If you hit a CAPTCHA, a login that needs credentials you don't have, a 2FA code, "
            "or anything else only a human can do, call request_human_help immediately."
        ),
    )
    history = await agent.run(max_steps=15)
    print(history.final_result())


asyncio.run(main())
