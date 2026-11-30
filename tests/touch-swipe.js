async function swipe(page, start, dx, dy) {
  const device = await page.context().newCDPSession(page);
  try {
    await device.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
    for (const fraction of [.25, .5, .75, 1]) {
      const touchPoints = [{ x: start.x + dx * fraction, y: start.y + dy * fraction }];
      await device.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints });
    }
    await device.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await device.detach();
  }
}

module.exports = { swipe };
