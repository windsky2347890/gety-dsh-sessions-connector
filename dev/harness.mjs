// Local harness: run the connector's poll() directly, outside Gety's host.
// Usage: deno run --allow-read --allow-env --import-map=<gety>/resources/deno/deno.json dev/harness.mjs
import Connector from "../dist/main.js";

const connector = new Connector();
connector.config = { redact_secrets: true };
connector.homeDir = Deno.env.get("USERPROFILE") ?? "C:\\Users\\QMasleepy";
connector.dataDir = Deno.env.get("TEMP") ?? ".";
connector.lastState = null;

let batches = 0;
let updates = 0;
let sample = null;
const started = Date.now();
for await (const result of connector.poll()) {
  batches += 1;
  updates += result.updates.length;
  if (!sample) {
    const first = result.updates.find((u) => u.kind === "upsert" || u.doc);
    if (first) sample = JSON.stringify(first).slice(0, 400);
  }
  if (batches % 5 === 0) {
    console.info(`... ${batches} batches / ${updates} updates`);
  }
}
console.info(
  `OK batches=${batches} updates=${updates} elapsed=${
    ((Date.now() - started) / 1000).toFixed(1)
  }s`,
);
console.info(`sample=${sample}`);
