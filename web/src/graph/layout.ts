// Plain elkjs needs web-worker, which Vite cannot bundle. The bundled build runs in this thread.
import ELK from "elkjs/lib/elk.bundled.js";
import { cardRoutes, elkGraph, placeNodes, refit, routesOf, type Laid, type Route, type View } from "./model.ts";
import type { Place } from "./types.ts";

const elk = new ELK();

export type Layout = { nodes: Laid[]; routes: Record<string, Route> };

export async function layout(v: View, places: Record<string, Place>): Promise<Layout> {
  const laid = await elk.layout(elkGraph(v));
  const routes = cardRoutes(v, laid, routesOf(laid));
  // The saved places go on after ELK, so a route to a moved node bends to it.
  const { nodes, routes: bent } = refit({ view: v, nodes: placeNodes(v, laid), routes }, v, places);
  return { nodes, routes: bent };
}
