import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { piRequire, piRoot } from "./pi-host.mjs";

// Node 25 also applies resolve hooks inside require.resolve.
const tuiUrl = pathToFileURL(piRequire.resolve("@earendil-works/pi-tui")).href;

export function resolve(specifier, context, nextResolve) {
  if (specifier === "@earendil-works/pi-coding-agent") {
    return { url: pathToFileURL(join(piRoot, "dist/index.js")).href, shortCircuit: true };
  }
  if (specifier === "@earendil-works/pi-tui") {
    return { url: tuiUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
