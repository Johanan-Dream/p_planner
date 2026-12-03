import { ensureCuratedSeeds } from "./store";
import { enrichAllPlaces } from "./google";
import { pool } from "@workspace/db";

const force = process.argv.includes("--force");

async function main() {
  await ensureCuratedSeeds();
  const summary = await enrichAllPlaces(force);
  console.log(
    `Seeded & enriched travel_places: ${summary.ok}/${summary.total} Google Places verified (${summary.failed} failed).`,
  );
  await pool?.end();
}

main().catch(async err => {
  console.error(err);
  await pool?.end();
  process.exit(1);
});
