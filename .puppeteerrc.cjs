/**
 * Puppeteer reads this file from the project root (cosmiconfig walks up from the directory it
 * runs in). `skipDownload` keeps `npm install` from fetching Puppeteer's Chrome, which only a real
 * bank sync needs. Install it with `npx puppeteer browsers install chrome`; naming the browser
 * installs it even with this setting.
 *
 * @type {import("puppeteer").Configuration}
 */
module.exports = {
  skipDownload: true,
};
