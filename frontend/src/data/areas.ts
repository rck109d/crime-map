import type { AreaKind } from "./filter";
import type { Manifest } from "./types";

/** The manifest's names for one kind of area, indexed by area id (id 0 is "none recorded"). */
export function areaNames(manifest: Manifest, kind: AreaKind): string[] {
  return { nhood: manifest.nhoods, npu: manifest.npus, zone: manifest.zones }[kind];
}

/** An area as it is named on screen: a neighborhood or zone, "NPU M", or "Area not recorded". */
export function areaName(manifest: Manifest, kind: AreaKind, id: number): string {
  const name = areaNames(manifest, kind)[id];
  if (!name) return "Area not recorded";
  return kind === "npu" ? `NPU ${name}` : name;
}
