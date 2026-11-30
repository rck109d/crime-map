// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaceSearchDeps } from "../data/placeSearch";
import { mapApi } from "../map/MapView";
import { app as realApp } from "../state";
import type { GoldenApp } from "../test/stateModule";
import { Search } from "./Search";

vi.mock("../state", () => import("../test/stateModule").then((m) => m.stateModule()));
vi.mock("../map/MapView", () => import("../test/mapModule").then((m) => m.mapModule()));
const app = realApp as unknown as GoldenApp;

/** Outside services that answer at once, with no waiting, recording what they were asked. */
function instantServices(body: unknown) {
  const asked: string[] = [];
  const deps: PlaceSearchDeps = {
    fetch: async (url) => {
      asked.push(url);
      return new Response(JSON.stringify(body));
    },
    now: () => 0,
    setTimer: (run) => {
      queueMicrotask(run);
      return 0;
    },
    clearTimer: () => {},
  };
  return { asked, services: () => deps };
}

beforeAll(async () => {
  await app.start();
});
beforeEach(() => {
  app.reset();
  app.deps.storage.data.clear();
});
afterEach(cleanup);

function open(element = <Search />) {
  render(element);
  fireEvent.click(screen.getByRole("button", { name: "Search the map" }));
  return screen.getByRole("searchbox") as HTMLInputElement;
}

describe("local search", () => {
  it("finds a street and filters the map to it", async () => {
    const box = open();
    fireEvent.input(box, { target: { value: "peachtree st ne" } });
    const street = await screen.findByRole("button", { name: /^Peachtree St NE\s*Street/ });
    fireEvent.click(street);
    expect(app.street.value?.name).toBe("PEACHTREE ST NE");
    expect(mapApi.fitStreet).toHaveBeenCalledWith(app.street.value!.box);
    expect(screen.queryByRole("searchbox")).toBeNull(); // the panel closed
  });

  it("finds an address by house number and opens it", async () => {
    const box = open();
    fireEvent.input(box, { target: { value: "1000 peachtree" } });
    fireEvent.click(await screen.findByRole("button", { name: /^1000 Peachtree St NE\s*Address/ }));
    expect(mapApi.showAddress).toHaveBeenCalledOnce();
    const [, , label, count] = vi.mocked(mapApi.showAddress).mock.calls[0];
    expect(label).toBe("1000 Peachtree St NE");
    expect(count).toBeGreaterThan(0);
  });

  it("finds a neighborhood and filters to it", async () => {
    const box = open();
    fireEvent.input(box, { target: { value: "old fourth" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Old Fourth Ward/ }));
    const id = app.manifest.value!.nhoods.indexOf("Old Fourth Ward");
    expect(app.area.value).toEqual({ kind: "nhood", id });
    expect(mapApi.fitArea).toHaveBeenCalledWith("nhood", id);
  });

  it("says when nothing matches", async () => {
    const box = open();
    fireEvent.input(box, { target: { value: "zzzz nowhere" } });
    expect(await screen.findByText(/Nothing found/)).toBeTruthy();
  });

  it("asks before leaving a location filter on that would hide the result", async () => {
    const midtown = app.manifest.value!.nhoods.indexOf("Midtown");
    app.area.value = { kind: "nhood", id: midtown };
    const box = open();
    fireEvent.input(box, { target: { value: "peachtree st ne" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Peachtree St NE\s*Street/ }));
    expect(screen.getByRole("alertdialog").textContent).toMatch(/limited to Midtown/);
    expect(app.street.value).toBeNull(); // nothing happens until answered

    fireEvent.click(screen.getByRole("button", { name: "Remove and go" }));
    expect(app.area.value).toBeNull();
    expect(app.street.value?.name).toBe("PEACHTREE ST NE");
  });

  it("can keep the filter and go anyway", async () => {
    const midtown = app.manifest.value!.nhoods.indexOf("Midtown");
    app.area.value = { kind: "nhood", id: midtown };
    const box = open();
    fireEvent.input(box, { target: { value: "peachtree st ne" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Peachtree St NE\s*Street/ }));
    fireEvent.click(screen.getByRole("button", { name: "Keep and go" }));
    expect(app.area.value).toEqual({ kind: "nhood", id: midtown });
    expect(app.street.value?.name).toBe("PEACHTREE ST NE");
  });
});

describe("outside search", () => {
  const photon = {
    features: [{ geometry: { coordinates: [-84.3733, 33.7851] }, properties: { name: "Piedmont Park", city: "Atlanta" } }],
  };

  it("asks Photon as you type, and goes to a picked place", async () => {
    const { asked, services } = instantServices(photon);
    open(<Search placeSearch={services} />);
    fireEvent.click(screen.getByRole("tab", { name: "Photon" }));
    expect(app.deps.storage.data.get("searchMode")).toBe("photon"); // remembered for next time
    fireEvent.input(screen.getByRole("searchbox"), { target: { value: "Piedmont" } });
    const hit = await screen.findByRole("button", { name: /Piedmont Park/ });
    expect(asked.length).toBe(1);
    expect(asked[0]).toContain("photon.komoot.io");
    fireEvent.click(hit);
    expect(mapApi.showPlace).toHaveBeenCalledWith([-84.3733, 33.7851], "Piedmont Park");
  });

  it("sends nothing to Nominatim until Search is pressed", async () => {
    const nominatim = [{ lat: "33.7851", lon: "-84.3733", name: "Piedmont Park", display_name: "Piedmont Park, Atlanta" }];
    const { asked, services } = instantServices(nominatim);
    open(<Search placeSearch={services} />);
    fireEvent.click(screen.getByRole("tab", { name: "Nominatim" }));
    fireEvent.input(screen.getByRole("searchbox"), { target: { value: "Piedmont Park" } });
    await Promise.resolve();
    expect(asked).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByRole("button", { name: /Piedmont Park/ })).toBeTruthy();
    expect(asked.length).toBe(1);
    expect(asked[0]).toContain("nominatim.openstreetmap.org");
  });

  it("opens on the service picked last time", () => {
    app.deps.storage.set("searchMode", "nominatim");
    open();
    expect(screen.getByRole("tab", { name: "Nominatim" }).getAttribute("aria-selected")).toBe("true");
  });

  it("says when a service cannot be reached", async () => {
    const deps: PlaceSearchDeps = {
      ...instantServices({}).services(),
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    };
    open(<Search placeSearch={() => deps} />);
    fireEvent.click(screen.getByRole("tab", { name: "Photon" }));
    fireEvent.input(screen.getByRole("searchbox"), { target: { value: "Piedmont" } });
    await waitFor(() => expect(screen.getByText(/Photon could not be reached/)).toBeTruthy());
  });
});
