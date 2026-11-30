// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Selection } from "../appState";
import { rowsAtAddress } from "../data/filter";
import { groupByIncident } from "../data/incidents";
import { mapApi } from "../map/MapView";
import { app as realApp } from "../state";
import type { GoldenApp } from "../test/stateModule";
import { SelectionHeader, SelectionList } from "./SelectionList";

vi.mock("../state", () => import("../test/stateModule").then((m) => m.stateModule()));
vi.mock("../map/MapView", () => import("../test/mapModule").then((m) => m.mapModule()));
const app = realApp as unknown as GoldenApp;

const ADDRESS = "1000 PEACHTREE ST NE";
let addressId = 0;

beforeAll(async () => {
  await app.start();
  const index = await app.searchIndex();
  const street = index.streets.find((s) => s.n === "PEACHTREE ST NE")!;
  // Rows of [house number, x, y, count, address id].
  for (let i = 0; i < street.a.length; i += 5) if (street.a[i] === 1000) addressId = street.a[i + 4];
});
beforeEach(async () => {
  app.reset();
  await app.setRange(app.resolvePreset("all"));
});
afterEach(cleanup);

function select(sel: Omit<Selection, "at"> & { at?: Selection["at"] }) {
  app.selection.value = { at: [-84.3838, 33.7811], ...sel };
  render(
    <>
      <SelectionHeader />
      <SelectionList />
    </>,
  );
}

const addressRows = () => rowsAtAddress(app.points.value!, app.summary.value!, addressId);

describe("selection list", () => {
  it("heads the list with how many incidents it holds", () => {
    const rows = addressRows();
    select({ rows, kind: "address", address: addressId, label: "1000 Peachtree St NE" });
    const count = groupByIncident(app.points.value!.flags, rows).length;
    expect(screen.getByRole("heading").textContent).toBe(`${count} incidents at this address`);
    expect(screen.getByText("1000 Peachtree St NE")).toBeTruthy();
  });

  it("shows a card per incident, filled in once its month's details arrive", async () => {
    select({ rows: addressRows(), kind: "address", address: addressId });
    const cards = screen.getAllByRole("listitem").filter((li) => li.classList.contains("incident"));
    expect(cards.length).toBe(25); // one page
    await waitFor(() => expect(within(cards[0]).getByText(ADDRESS)).toBeTruthy());
    expect(within(cards[0]).getByText("Reported")).toBeTruthy();
    expect(within(cards[0]).getByText("Report")).toBeTruthy();
    expect(app.fetched.some((f) => f.startsWith("detail/"))).toBe(true);
  });

  it("pages through long lists", async () => {
    const rows = addressRows();
    const total = groupByIncident(app.points.value!.flags, rows).length;
    expect(total).toBeGreaterThan(25);
    select({ rows, kind: "address", address: addressId });
    fireEvent.click(screen.getByRole("button", { name: `Show ${Math.min(25, total - 25)} more` }));
    const cards = screen.getAllByRole("listitem").filter((li) => li.classList.contains("incident"));
    expect(cards.length).toBe(Math.min(50, total));
  });

  it("offers the other incidents at a spot's address, keeping this list to come back to", async () => {
    const rows = addressRows().slice(0, 1);
    select({ rows, kind: "spot" });
    fireEvent.click(await screen.findByRole("button", { name: /other incidents? at this address/ }));
    expect(mapApi.showAddress).toHaveBeenCalledOnce();
    const [, id, label, , previous] = vi.mocked(mapApi.showAddress).mock.calls[0];
    expect([id, label]).toEqual([addressId, "1000 Peachtree St NE"]);
    expect(previous?.rows).toEqual(rows);
  });

  it("filters to an incident's street", async () => {
    select({ rows: addressRows().slice(0, 1), kind: "spot" });
    fireEvent.click(await screen.findByRole("button", { name: "On Peachtree St NE" }));
    await waitFor(() => expect(app.street.value?.name).toBe("PEACHTREE ST NE"));
    expect(mapApi.fitStreet).toHaveBeenCalledWith(app.street.value!.box);
  });

  it("explains an empty address, and offers to drop the dates and filters", async () => {
    app.firearmOnly.value = true;
    await app.setRange(app.resolvePreset("7d"));
    select({ rows: [], kind: "address", address: addressId, label: "1000 Peachtree St NE", known: 12 });
    expect(screen.getByRole("heading").textContent).toBe("Nothing here matches");
    expect(screen.getByText(/No incidents at this address match/)).toBeTruthy();
    expect(screen.getByText("12 incidents reported here in all the data.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all dates, without filters" }));
    await waitFor(() => expect(mapApi.showAddress).toHaveBeenCalledOnce());
    expect(app.applied.value.preset).toBe("all");
    expect(app.firearmOnly.value).toBe(false);
  });

  it("goes back to the list it was opened from", () => {
    const previous: Selection = { rows: addressRows().slice(0, 1), kind: "spot", at: [0, 0] };
    select({ rows: addressRows(), kind: "address", address: addressId, previous });
    fireEvent.click(screen.getByRole("button", { name: "Back to the previous list" }));
    expect(app.selection.value).toBe(previous);
  });

  it("says when the details cannot be loaded", async () => {
    app.offline = true;
    select({ rows: addressRows().slice(0, 1), kind: "spot" });
    expect(await screen.findByText(/Could not load the details/)).toBeTruthy();
  });
});
