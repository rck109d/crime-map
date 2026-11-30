/**
 * A stand-in for map/MapView.tsx in component tests: MapLibre needs WebGL,
 * which a test DOM does not have, so the map is replaced by spies.
 *
 *   vi.mock("../map/MapView", () => import("../test/mapModule").then((m) => m.mapModule()));
 *
 * The end-to-end suite (e2e/) covers the real map.
 */
import { signal } from "@preact/signals";
import { vi } from "vitest";

export function mapModule() {
  return {
    PLACE_METERS: 100,
    hexLegend: signal<{ breaks: number[]; radius: number } | null>(null),
    mapInsets: signal({ top: 0, bottom: 0, left: 0, right: 0 }),
    mapApi: {
      fitVisible: vi.fn(),
      fitArea: vi.fn(),
      resetView: vi.fn(),
      fitStreet: vi.fn(),
      showAddress: vi.fn(),
      showPlace: vi.fn(),
      reveal: vi.fn(),
    },
    MapView: () => null,
  };
}
