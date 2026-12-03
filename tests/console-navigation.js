async function openNavigation(page) {
  const menu = page.locator("#navigation-menu:enabled");
  await menu.waitFor({ state: "attached" });
  if (await menu.isVisible() && !await page.locator("#navigation-drawer").isVisible()) {
    await menu.click();
  }
}

async function navigate(page, selector) {
  await openNavigation(page);
  await page.locator(selector).click();
}

async function selectChannel(page, id) {
  await openNavigation(page);
  const channel = page.locator(`[data-channel-tab="${id}"]`);
  if (!await channel.isVisible()) {
    await page.locator(id.startsWith("In") ? "#nav-inputs" : "#nav-outputs").click();
  }
  await channel.click();
}

module.exports = { navigate, openNavigation, selectChannel };
