import { perpToSpot } from './symbols.js';

/** Run promise-returning tasks in batches of `limit`, pausing between batches to respect rate limits. */
export async function fetchWithConcurrencyLimit(tasks, limit = 10, delayBetweenBatches = 200) {
  const results = [];
  for (let i = 0; i < tasks.length; i += limit) {
    results.push(...await Promise.all(tasks.slice(i, i + limit).map(task => task())));
    if (i + limit < tasks.length) await new Promise(resolve => setTimeout(resolve, delayBetweenBatches));
  }
  return results;
}

// Mid and bid-ask spread (percent of mid) of one market. A failed fetch gives nulls and `error`: the pair is then rejected.
async function getSingleSpread(hyperliquid, symbol, isSpot) {
  try {
    const coin = isSpot ? hyperliquid.getCoinForOrderbook(symbol, await hyperliquid.getAssetId(symbol, true)) : symbol;
    const { levels } = await hyperliquid.infoRequest(hyperliquid.buildL2BookPayload(coin), 2);
    const bid = parseFloat(levels?.[0]?.[0]?.px);
    const ask = parseFloat(levels?.[1]?.[0]?.px);
    if (!(bid > 0) || !(ask > 0)) throw new Error('Empty or invalid orderbook');
    const mid = (bid + ask) / 2;
    return { symbol, isSpot, mid, spreadPercent: (ask - bid) / mid * 100 };
  } catch (error) {
    return { symbol, isSpot, mid: null, spreadPercent: null, error: error.message };
  }
}

/** Bid-ask spreads of the PERP and SPOT market of each pair, paced by config.rateLimit. */
export async function getBidAskSpreads(hyperliquid, perpSymbols, config = {}) {
  const tasks = perpSymbols.flatMap(symbol => [
    () => getSingleSpread(hyperliquid, symbol, false),
    () => getSingleSpread(hyperliquid, perpToSpot(symbol), true)
  ]);
  return fetchWithConcurrencyLimit(tasks, config.rateLimit?.maxConcurrentRequests, config.rateLimit?.delayBetweenBatches);
}

/** PERP-SPOT basis of each pair (spot mid vs perp mid, percent), from one allMids snapshot. */
export async function getPerpSpotSpreads(hyperliquid, perpSymbols) {
  const mids = await hyperliquid.getAllMids();
  const results = [];
  for (const perpSymbol of perpSymbols) {
    try {
      const spotSymbol = perpToSpot(perpSymbol);
      const spotCoin = hyperliquid.getCoinForOrderbook(spotSymbol, await hyperliquid.getAssetId(spotSymbol, true));
      const perpMid = parseFloat(mids[perpSymbol]);
      const spotMid = parseFloat(mids[spotCoin]);
      if (!(perpMid > 0) || !(spotMid > 0)) throw new Error(`No mid price for ${perpSymbol} or ${spotSymbol} (${spotCoin})`);
      results.push({ perpSymbol, spreadPercent: (spotMid / perpMid - 1) * 100 });
    } catch (error) {
      results.push({ perpSymbol, spreadPercent: null, error: error.message });
    }
  }
  return results;
}
