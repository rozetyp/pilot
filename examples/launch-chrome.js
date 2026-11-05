// Launch Chrome for the examples and tests.
// Uses Puppeteer's own Chrome if it was downloaded, otherwise an installed Google Chrome.
// (npm 11+ skips Puppeteer's download step unless you approve it.)
const puppeteer = require("puppeteer");

module.exports = async function launchChrome(opts = {}) {
  try {
    return await puppeteer.launch(opts);
  } catch (first) {
    try {
      return await puppeteer.launch({ ...opts, channel: "chrome" });
    } catch {
      console.error(
        "\nCould not start Chrome. Either install Google Chrome, or download Puppeteer's copy:\n" +
        "  npx puppeteer browsers install chrome\n"
      );
      throw first;
    }
  }
};
