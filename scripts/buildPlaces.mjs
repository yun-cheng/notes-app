// Builds public/places/cities.tsv, the world's towns and cities the app names places by, on the device (since
// 2026-12-05): every place of 5,000 people or more in GeoNames (CC BY 4.0, through the all-the-cities package), one a
// line: name, country code, latitude, longitude (to about a kilometre), largest first. Run again to refresh it:
// node scripts/buildPlaces.mjs
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const cities = createRequire(import.meta.url)('all-the-cities');
const lines = cities
  .filter((c) => c.population >= 5000 && c.name && !/[\t\n]/.test(c.name))
  .sort((a, b) => b.population - a.population)
  .map((c) => [c.name, c.country, c.loc.coordinates[1].toFixed(2), c.loc.coordinates[0].toFixed(2)].join('\t'));
writeFileSync('public/places/cities.tsv', `${lines.join('\n')}\n`);
console.log(`${lines.length} places`);
