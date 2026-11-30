import { readFile } from "node:fs/promises";
import { expect, fmt, golden, headline, openAt, PIEDMONT_PARK, showPanel, test } from "./fixtures";

const hashOf = async (page: import("@playwright/test").Page) =>
  new URLSearchParams((await page.evaluate(() => location.hash)).slice(1));

test.describe("opening the map", () => {
  test("shows the last 90 days of the data", async ({ page, network }) => {
    const expected = await golden();
    await openAt(page);
    await expect(headline(page)).toHaveText(fmt(expected.summary.value!.total));
    await expect(page.getByRole("button", { name: /Last 90 days/ })).toBeVisible();
    // Only the year the range reaches (2026-08-25 to 2026-11-22) was downloaded, and the search index not at all.
    expect(network.data.filter((p) => p.startsWith("points-"))).toEqual(["points-2026.bin"]);
    expect(network.data).not.toContain("search.json");
  });

  test("draws the map", async ({ page }) => {
    await openAt(page);
    const canvas = page.locator("canvas.maplibregl-canvas");
    await expect(canvas).toBeVisible();
    const box = (await canvas.boundingBox())!;
    expect(box.width).toBeGreaterThan(100);
    expect(box.height).toBeGreaterThan(100);
  });

  test("opens a shared link with its dates, filters and tab", async ({ page }) => {
    const link = "r=all&f=1&a=nhood:Midtown&t=trends";
    const expected = await golden(link);
    await openAt(page, link);
    await expect(headline(page)).toHaveText(fmt(expected.summary.value!.total));
    await expect(page.getByRole("button", { name: /All data/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Firearm involved" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Remove area filter: Midtown" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Trends" })).toHaveAttribute("aria-selected", "true");
    await showPanel(page);
    await expect(page.getByRole("img", { name: /Line chart/ })).toBeVisible();
  });

  test("ignores the parts of a link it cannot use", async ({ page }) => {
    const expected = await golden();
    await openAt(page, "r=nonsense&g=12&o=NOPE&a=nhood:Atlantis");
    await expect(headline(page)).toHaveText(fmt(expected.summary.value!.total));
    await expect(page.getByRole("button", { name: /Remove area filter/ })).toHaveCount(0);
  });
});

test.describe("filters", () => {
  test("a preset range changes the count and the link", async ({ page }) => {
    const expected = await golden("r=all");
    await openAt(page);
    await page.getByRole("button", { name: /Last 90 days/ }).click();
    await page.getByRole("option", { name: /All data/ }).click();
    await expect(headline(page)).toHaveText(fmt(expected.summary.value!.total));
    await expect.poll(async () => (await hashOf(page)).get("r")).toBe("all");
  });

  test("flag filters narrow the count, and clear together", async ({ page }) => {
    const all = await golden();
    const firearm = await golden("f=1");
    await openAt(page);
    await page.getByRole("button", { name: "Firearm involved" }).click();
    await expect(headline(page)).toHaveText(fmt(firearm.summary.value!.total));
    await expect.poll(async () => (await hashOf(page)).get("f")).toBe("1");
    await page.getByRole("button", { name: "Clear all" }).click();
    await expect(headline(page)).toHaveText(fmt(all.summary.value!.total));
  });

  test("a category can be switched off from the legend", async ({ page }) => {
    await openAt(page);
    const legend = page.getByRole("group", { name: "Categories shown" });
    const first = legend.getByRole("button").first();
    await first.click();
    await expect(first).toHaveAttribute("aria-pressed", "false");
    await expect.poll(async () => (await hashOf(page)).get("g")).toMatch(/^[01]{4}$/);
  });
});

test.describe("search", () => {
  test("finds a street and limits the map to it", async ({ page, network }) => {
    const expected = await golden("r=all&s=PEACHTREE ST NE");
    await openAt(page, "r=all");
    await page.getByRole("button", { name: "Search the map" }).click();
    await page.getByRole("searchbox").fill("peachtree st ne");
    await page.getByRole("button", { name: /^Peachtree St NE\s*Street/ }).click();
    await expect(page.getByRole("button", { name: "Remove street filter: Peachtree St NE" })).toBeVisible();
    await expect(headline(page)).toHaveText(fmt(expected.summary.value!.total));
    await expect.poll(async () => (await hashOf(page)).get("s")).toBe("PEACHTREE ST NE");
    expect(network.data).toContain("search.json");
  });

  test("opens an address's incidents", async ({ page }) => {
    await openAt(page, "r=all");
    await page.getByRole("button", { name: "Search the map" }).click();
    await page.getByRole("searchbox").fill("1000 peachtree");
    await page.getByRole("button", { name: /^1000 Peachtree St NE\s*Address/ }).click();
    await expect(page.getByRole("heading", { name: /incidents? at this address/ })).toBeVisible();
    await expect(page.locator(".incident").first()).toContainText("1000 PEACHTREE ST NE");
  });

  test("goes to a place found by Photon", async ({ page, network }) => {
    await openAt(page, "r=all");
    await page.getByRole("button", { name: "Search the map" }).click();
    await page.getByRole("tab", { name: "Photon" }).click();
    await page.getByRole("searchbox").fill("Piedmont");
    await page.getByRole("button", { name: new RegExp(PIEDMONT_PARK.name) }).click();
    await expect(page.getByText(PIEDMONT_PARK.name, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: /within 100 m|Nothing here matches/ })).toBeVisible();
    expect(network.outside).toContain("photon.komoot.io");
  });
});

test.describe("the map", () => {
  test("a tap lists the incidents there", async ({ page }) => {
    // Centred on 1000 Peachtree St NE, close in, with every date shown.
    await openAt(page, "r=all&v=33.7811,-84.3838,18");
    const canvas = page.locator("canvas.maplibregl-canvas");
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByRole("heading", { name: /\d+ incidents? here|^1 incident$/ })).toBeVisible();
    await expect(page.locator(".incident").first()).toContainText("PEACHTREE ST NE");
  });

  test("switches to density and back", async ({ page }) => {
    await openAt(page);
    const style = page.getByRole("group", { name: "Map style" });
    await style.getByRole("button", { name: "Density" }).click();
    await expect.poll(async () => (await hashOf(page)).get("m")).toBe("density");
    await expect(page.getByLabel(/per .* hexagon: color scale/)).toBeVisible();
    await style.getByRole("button", { name: "Points" }).click();
    await expect.poll(async () => (await hashOf(page)).get("m")).toBeNull();
  });

  test("records where the map is moved to in the link", async ({ page }) => {
    await openAt(page, "v=33.7811,-84.3838,15");
    const canvas = page.locator("canvas.maplibregl-canvas");
    const box = (await canvas.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 3];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 150, y, { steps: 8 });
    await page.mouse.up();
    // Dragged left: the map now looks further east.
    await expect
      .poll(async () => Number((await hashOf(page)).get("v")?.split(",")[1]))
      .toBeGreaterThan(-84.3838);
  });
});

test.describe("when the data will not load", () => {
  test("a failed year offers to try again", async ({ page, network, errors }) => {
    errors.allow(/status of 503/);
    const expected = await golden();
    network.failData("points-2026.bin");
    await page.goto("./");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("could not be loaded");
    await expect(alert).toContainText("HTTP 503");
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(alert).toHaveCount(0);
    await expect(headline(page)).toHaveText(fmt(expected.summary.value!.total));
  });

  test("a failed manifest says the data could not be loaded", async ({ page, network, errors }) => {
    errors.allow(/status of 503/);
    network.failData("manifest.json");
    await page.goto("./");
    await expect(page.getByRole("alert")).toContainText("The incident data could not be loaded.");
  });
});

test.describe("about and export", () => {
  test("remembers a chosen theme across visits", async ({ page }) => {
    await openAt(page);
    await page.getByRole("button", { name: /About this map/ }).click();
    await page.getByRole("group", { name: "Color theme" }).getByRole("button", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("downloads what the filters show as CSV", async ({ page }) => {
    const expected = await golden("r=7d");
    await openAt(page, "r=7d");
    await page.getByRole("button", { name: /About this map/ }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /CSV/ }).click()]);
    expect(download.suggestedFilename()).toMatch(/^atlanta-incidents_2026-11-16_2026-11-22\.csv$/);
    const text = await readFile((await download.path())!, "utf8");
    const lines = text.trim().split(/\r?\n/);
    expect(lines.length - 1).toBe(expected.summary.value!.total);
  });
});
