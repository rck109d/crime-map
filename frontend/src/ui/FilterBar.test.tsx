// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app as realApp } from "../state";
import type { GoldenApp } from "../test/stateModule";
import { FilterBar } from "./FilterBar";

vi.mock("../state", () => import("../test/stateModule").then((m) => m.stateModule()));
const app = realApp as unknown as GoldenApp;

beforeAll(async () => {
  await app.start();
});
beforeEach(async () => {
  app.reset();
  await app.setRange(app.resolvePreset("90d"));
});
afterEach(cleanup);

describe("FilterBar", () => {
  it("names the range on screen", () => {
    render(<FilterBar />);
    expect(screen.getByRole("button", { name: /Last 90 days/ })).toBeTruthy();
  });

  it("changes the range from a preset", async () => {
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /Last 90 days/ }));
    const presets = screen.getByRole("listbox", { name: "Preset ranges" });
    const all = within(presets).getByRole("option", { name: /All data/ });
    expect(all.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(all);
    await waitFor(() => expect(app.applied.value.preset).toBe("all"));
    expect(screen.getByRole("button", { name: /All data/ })).toBeTruthy();
  });

  it("applies a custom range, and refuses one that ends before it starts", async () => {
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /Last 90 days/ }));
    const [from, to] = [screen.getByLabelText("From"), screen.getByLabelText("To")] as HTMLInputElement[];
    fireEvent.input(from, { target: { value: "2026-10-01" } });
    fireEvent.input(to, { target: { value: "2026-09-01" } });
    expect(screen.getByRole("alert").textContent).toMatch(/end date is before the start/);
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.input(to, { target: { value: "2026-10-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(app.applied.value.preset).toBe("custom"));
    const cal = app.calendar.value!;
    expect([cal.iso(app.applied.value.d0), cal.iso(app.applied.value.d1)]).toEqual(["2026-10-01", "2026-10-31"]);
  });

  it("refuses dates outside the data", () => {
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /Last 90 days/ }));
    fireEvent.input(screen.getByLabelText("To"), { target: { value: "2030-01-01" } });
    expect(screen.getByRole("alert").textContent).toMatch(/no data outside/);
  });

  it("toggles the flag filters and offers to clear them", () => {
    render(<FilterBar />);
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull();
    const firearm = screen.getByRole("button", { name: "Firearm involved" });
    fireEvent.click(firearm);
    expect(app.firearmOnly.value).toBe(true);
    expect(firearm.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(app.firearmOnly.value).toBe(false);
  });

  it("shows a chip for each location filter that removes it", () => {
    const midtown = app.manifest.value!.nhoods.indexOf("Midtown");
    app.area.value = { kind: "nhood", id: midtown };
    app.polygon.value = [
      [-84.39, 33.77],
      [-84.38, 33.77],
      [-84.38, 33.78],
    ];
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: "Remove area filter: Midtown" }));
    expect(app.area.value).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove drawn area" }));
    expect(app.polygon.value).toBeNull();
  });

  it("picks offenses from a searchable list with counts", () => {
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: "All offenses" }));
    fireEvent.input(screen.getByLabelText("Search offenses"), { target: { value: "robb" } });
    const robbery = screen.getByRole("checkbox", { name: /Robbery/ });
    fireEvent.click(robbery);
    const id = app.manifest.value!.offenses.findIndex((o) => o.name === "Robbery");
    expect(app.offenseSel.value).toEqual([id]);
    expect(screen.getByRole("button", { name: "Robbery" })).toBeTruthy(); // the chip names it
    fireEvent.click(screen.getByRole("button", { name: "Show all offenses" }));
    expect(app.offenseSel.value).toEqual([]);
  });
});
