// Plain elkjs needs web-worker, which Vite cannot bundle. The bundled build runs in this thread.
import ELK from "elkjs/lib/elk.bundled.js";
import { elkGraph, placeNodes, type Laid, type View } from "./model.ts";
import type { Place } from "./types.ts";

const elk = new ELK();

export async function layout(v: View, places: Record<string, Place>): Promise<Laid[]> {
  return placeNodes(v, await elk.layout(elkGraph(v)), places);
}
