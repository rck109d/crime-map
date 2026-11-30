// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./app";
import { app as realApp } from "./state";
import type { GoldenApp } from "./test/stateModule";
import { fmt } from "./ui/format";

vi.mock("./state", () => import("./test/stateModule").then((m) => m.stateModule()));
vi.mock("./map/MapView", () => import("./test/mapModule").then((m) => m.mapModule()));
const app = realApp as unknown as GoldenApp;

// One app serves the whole file, so years loaded by one test stay loaded for
// the next: the failure tests ask for years no earlier test has loaded.
beforeEach(() => app.reset());
afterEach(cleanup);

describe("App", () => {
  it("shows the incident count and the categories once the data is in", async () => {
    render(<App />);
    expect(screen.getByRole("status").textContent).toMatch(/Loading incidents/);
    await app.start();
    const total = app.summary.value!.total;
    await waitFor(() => expect(document.querySelector(".headline-count strong")!.textContent).toBe(fmt(total)));
    const legend = screen.getByRole("group", { name: "Categories shown" });
    const toggles = within(legend).getAllByRole("button");
    expect(toggles.length).toBe(4);

    fireEvent.click(toggles[0]);
    expect(app.groupsOn.value.filter(Boolean).length).toBe(3);
    expect(toggles[0].getAttribute("aria-pressed")).toBe("false");
  });

  it("switches tabs", async () => {
    await app.start();
    render(<App />);
    fireEvent.click(screen.getByRole("tab", { name: "Areas" }));
    expect(app.tab.value).toBe("areas");
    expect(screen.getByRole("tab", { name: "Areas" }).getAttribute("aria-selected")).toBe("true");
  });

  it("can carry on with the dates already shown after a failure", async () => {
    await app.start();
    await app.setRange(app.resolvePreset("90d"));
    render(<App />);
    app.offline = true;
    const cal = app.calendar.value!;
    await app.setRange({ preset: "custom", d0: cal.dayOf("2016-01-01"), d1: cal.dayOf("2016-12-31") });
    const alert = await screen.findByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Keep current dates" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(app.applied.value.preset).toBe("90d");
  });

  it("offers to retry a range that failed, or keep the dates on screen", async () => {
    await app.start();
    render(<App />);
    app.offline = true;
    // A range reaching years not yet loaded has to download.
    await app.setRange(app.resolvePreset("all"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Those dates could not be loaded/);

    app.offline = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(app.applied.value.preset).toBe("all"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

});
