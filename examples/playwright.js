/*
  Pilot with Playwright.

  Playwright doesn't expose the browser's CDP address, so launch Chromium with a debugging
  port and pass that address to rescue().

    npm install playwright && npx playwright install chromium
    npm start                       # in another terminal
    node examples/playwright.js
*/
const { chromium } = require("playwright");

const PILOT_URL = process.env.PILOT_URL || "http://localhost:3001";
const CDP_PORT = 9222;
const pilot = require("../sdk")(PILOT_URL);

(async () => {
  const browser = await chromium.launch({ args: [`--remote-debugging-port=${CDP_PORT}`] });
  const page = await browser.newPage();
  await page.goto(`${PILOT_URL}/public/test.html`);

  const result = await pilot.rescue(page, "Fill in the form, then click Done", {
    cdpUrl: `http://127.0.0.1:${CDP_PORT}`,
  });
  console.log(result.solved ? "Solved, continuing." : `Not solved: ${result.error}`);

  await browser.close();
})();
