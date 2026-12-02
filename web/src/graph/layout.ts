// Plain elkjs needs web-worker, which Vite cannot bundle. The bundled build runs in this thread.
import ELK from "elkjs/lib/elk.bundled.js";
import { cardRoutes, elkGraph, placeNodes, routesOf, type Laid, type Route, type View } from "./model.ts";
import type { Place } from "./types.ts";

const elk = new ELK();

export type Layout = { nodes: Laid[]; routes: Record<string, Route> };

export async function layout(v: View, places: Record<string, Place>): Promise<Layout> {
  const laid = await elk.layout(elkGraph(v));
  return { nodes: placeNodes(v, laid, places), routes: cardRoutes(v, laid, routesOf(laid)) };
}
