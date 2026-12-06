module.exports = async (page, mark) => {
  await page.waitForTimeout(800);
  await page.fill('#u','demo'); await page.fill('#p','secreto'); await page.click('#loginbtn'); await page.waitForTimeout(800);
  await page.fill('#q','pallet'); await page.click('#search'); await page.waitForTimeout(800);
  await page.click('#create'); await page.waitForTimeout(800);
  await page.click('#cancel'); await page.waitForTimeout(800);
};
