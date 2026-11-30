// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app as realApp } from "../state";
import type { GoldenApp } from "../test/stateModule";
import { About } from "./About";
import { Areas } from "./Areas";
import { fmt } from "./format";
import { Overview } from "./Overview";
import { TrendChart } from "./TrendChart";

vi.mock("../state", () => import("../test/stateModule").then((m) => m.stateModule()));
vi.mock("../map/MapView", () => import("../test/mapModule").then((m) => m.mapModule()));
const app = realApp as unknown as GoldenApp;

beforeAll(async () => {
  await app.start();
});
beforeEach(async () => {
  app.reset();
  await app.setRange(app.resolvePreset("1y"));
});
afterEach(cleanup);

describe("Overview", () => {
  it("shows the flag counts from the summary", () => {
    render(<Overview />);
    const s = app.summary.value!;
    const tile = (label: string) => screen.getByText(label).closest(".tile")!;
    expect(within(tile("Firearm involved") as HTMLElement).getByText(fmt(s.firearm))).toBeTruthy();
    expect(within(tile("Family violence") as HTMLElement).getByText(fmt(s.familyViolence))).toBeTruthy();
  });

  it("says how many incidents have no position, when some do", async () => {
    await app.setRange(app.resolvePreset("all"));
    render(<Overview />);
    const s = app.summary.value!;
    expect(s.total - s.mapped).toBeGreaterThan(0);
    expect(screen.getByText("Not on the map")).toBeTruthy();
  });

  it("explains the older records when the range reaches them", async () => {
    render(<Overview />);
    expect(screen.queryByText(/older records system/)).toBeNull();
    await app.setRange(app.resolvePreset("all"));
    cleanup();
    render(<Overview />);
    expect(screen.getByText(/older records system/)).toBeTruthy();
  });
});

describe("TrendChart", () => {
  // A test DOM does no layout, so the chart never gets a width to draw at;
  // the end-to-end suite checks the drawing itself.
  it("offers the numbers as a table", () => {
    const { container } = render(<TrendChart />);
    expect(container.querySelector(".chart")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show as table" }));
    expect(container.querySelector(".chart")).toBeNull();
    expect(screen.getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show chart" }));
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("says so when nothing matches", () => {
    // A drawn area in the far corner of the map, where no incident is.
    app.polygon.value = [
      [-84.74, 33.51],
      [-84.73, 33.51],
      [-84.73, 33.52],
    ];
    render(<TrendChart />);
    expect(app.summary.value!.total).toBe(0);
    expect(screen.getByText("No incidents match these filters.")).toBeTruthy();
  });

  it("lets the smoothing be chosen", () => {
    render(<TrendChart />);
    const choices = within(screen.getByRole("group", { name: "Smoothing" })).getAllByRole("button");
    expect(choices.length).toBeGreaterThan(1);
    fireEvent.click(choices.at(-1)!);
    expect(app.smoothing.value).not.toBe(-1);
  });
});

describe("Areas", () => {
  it("switches between neighborhoods, NPUs and zones", () => {
    render(<Areas />);
    const kinds = within(screen.getByRole("group", { name: "Area type" })).getAllByRole("button");
    fireEvent.click(kinds[2]);
    expect(app.areaKind.value).toBe("zone");
    expect(screen.getAllByText(/Zone \d/).length).toBeGreaterThan(0);
  });
});

describe("About", () => {
  it("states the data's dates, and remembers a chosen theme", () => {
    render(<About open onClose={() => {}} />);
    expect(screen.getAllByText(/November 22, 2026|Nov 22, 2026/).length).toBeGreaterThan(0);
    const themes = screen.getByRole("group", { name: "Color theme" });
    fireEvent.click(within(themes).getByRole("button", { name: "Dark" }));
    expect(app.theme.value).toBe("dark");
    expect(app.deps.storage.data.get("theme")).toBe("dark");
    fireEvent.click(within(themes).getByRole("button", { name: "Match device" }));
    expect(app.deps.storage.data.has("theme")).toBe(false);
  });
});
