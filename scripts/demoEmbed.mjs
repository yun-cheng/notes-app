/**
 * Dev/demo-only deterministic semantic topic embedder (never shipped in production — production uses Cloudflare
 * Workers AI `@cf/baai/bge-m3`). Maps common synonyms and cross-lingual terms onto a 12-dimensional topic space so
 * fuzzy semantic search ("seaside" -> beach/ocean, "evening meal" -> curry/dinner, "temple" -> shrine/torii,
 * "alpine" -> lake/mountains) can be exercised locally against `npm run demo` without remote Workers AI credentials.
 */
const TOPICS = [
  /beach|coast|ocean|sea|seaside|shore|waves|sand|pier|sunset|umbrella|lighthouse|dunes|horizon|golden|water|海|夕陽|海邊/i,
  /shrine|temple|torii|kyoto|japan|fushimi|inari|gate|vermilion|神社|鳥居|京都|日本/i,
  /train|station|shinkansen|platform|rail|transit|subway|commute|map|route|directions|駅|電車|新幹線/i,
  /food|meal|dinner|lunch|curry|bowl|recipe|cooking|homemade|eat|dish|rice|spinach|chickpea|美食|晚餐|咖哩/i,
  /cake|dessert|baking|pastry|sweet|candle|candles|birthday|celebration|party|蛋糕|甜點|慶生/i,
  /mountain|mountains|alpine|lake|hiking|nature|landscape|peaks|pine|trail|outdoors|reflection|山|湖|自然/i,
  /snow|winter|cold|ice|snowfall|frost|freezing|street|雪|冬天/i,
  /city|skyline|buildings|river|dusk|urban|downtown|bridge|lights|metropolis|night|城市|夜景/i,
  /work|office|whiteboard|launch|planning|notes|diagram|wireframe|sketch|design|ui|sidebar|meeting|startup|工作|白板/i,
  /garden|tomato|tomatoes|plant|plants|vegetables|harvest|backyard|vine|grow|fresh|produce|番茄|花園/i,
  /family|people|friends|vacation|holiday|sunny|portrait|together|trip|travel|家人|旅行/i,
  /document|text|sign|board|notebook|paper|receipt|menu|page|文件|招牌/i,
];

function quantize(floats) {
  let normSq = 0;
  for (const v of floats) normSq += v * v;
  if (normSq <= 0) return null;
  const inv = 1 / Math.sqrt(normSq);
  let maxAbs = 0;
  for (const v of floats) maxAbs = Math.max(maxAbs, Math.abs(v * inv));
  const scale = maxAbs > 0 ? 127 / maxAbs : 127;
  const bytes = new Uint8Array(floats.length);
  for (let i = 0; i < floats.length; i++) bytes[i] = Math.max(-127, Math.min(127, Math.round(floats[i] * inv * scale))) & 0xff;
  return btoa(String.fromCharCode(...bytes));
}

/** @param {string} text @returns {string | null} */
export function demoEmbed(text) {
  const vec = new Array(TOPICS.length).fill(0);
  let hits = 0;
  for (let i = 0; i < TOPICS.length; i++) {
    const matches = text.match(new RegExp(TOPICS[i].source, 'gi'));
    if (matches?.length) {
      vec[i] = Math.min(3, matches.length);
      hits++;
    }
  }
  return hits > 0 ? quantize(vec) : null;
}
