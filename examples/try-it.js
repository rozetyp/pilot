/*
  Try Pilot in one command:  npm run demo

  Starts a Pilot server, opens a test page in a headless Chrome (playing the "agent"),
  and asks for help. Open the printed link, do what it asks, and click Done: the
  script then reads the page to show the agent sees exactly what you did.
*/
const { server } = require("../server");
const launchChrome = require("./launch-chrome");

const PORT = Number(process.env.PORT) || 3001;
const BASE = `http://localhost:${PORT}`;

server.listen(PORT, async () => {
  console.log(`Pilot server running on ${BASE}`);
  const pilot = require("../sdk")(BASE);

  const browser = await launchChrome({ headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(`${BASE}/public/test.html`);
  console.log("Agent: opened the test page and got stuck.");

  // quiet: the server in this same process already prints the link.
  const result = await pilot.rescue(page, "Type your name into the first text field, tick 'I agree to the terms', then click Done", { quiet: true });

  if (result.solved) {
    const seen = await page.evaluate(() => ({
      firstTextField: document.querySelector("input[type=text]")?.value || "(empty)",
      agreedToTerms: [...document.querySelectorAll("label")]
        .find((l) => l.textContent.includes("I agree to the terms"))?.querySelector("input").checked,
    }));
    console.log("Agent: solved. The page now has:", seen);
  } else {
    console.log("Agent: not solved:", result.error, result.message || "");
  }

  await browser.close();
  server.close();
  process.exit(0);
});
