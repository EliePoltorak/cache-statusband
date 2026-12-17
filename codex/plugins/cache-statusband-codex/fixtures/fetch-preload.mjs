// Test-only: run a process with NODE_OPTIONS=--import <this file> to replace fetch with answers
// from the JSON file named by CSB_FETCH_FIXTURE ({ "<full url>": { status?, body, delayMs? } }).
// Every requested URL is appended to the file named by CSB_FETCH_LOG. A URL with no entry fails
// like a network error. The updater itself has no such override: this is the test's seam.
import { appendFileSync, readFileSync } from "node:fs";

if (process.env.CSB_FETCH_FIXTURE) {
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input);
    if (process.env.CSB_FETCH_LOG) appendFileSync(process.env.CSB_FETCH_LOG, `${url}\n`);
    const route = JSON.parse(readFileSync(process.env.CSB_FETCH_FIXTURE, "utf8"))[url];
    if (!route) throw new TypeError(`fetch failed: no fixture for ${url}`);
    if (route.delayMs) await new Promise((resolve) => setTimeout(resolve, route.delayMs));
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
  };
}
