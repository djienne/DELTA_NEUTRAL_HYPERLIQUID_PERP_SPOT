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

/** IOC taker fill against book levels [[bids], [asks]] ({px, sz} strings) up to limitPx. */
export function walkBook(levels, isBuy, limitPx, size) {
  let filled = 0;
  let notional = 0;
  for (const level of levels[isBuy ? 1 : 0] || []) {
    const px = parseFloat(level.px);
    if (isBuy ? px > limitPx : px < limitPx) break;
    const take = Math.min(parseFloat(level.sz), size - filled);
    filled += take;
    notional += take * px;
    if (filled >= size - 1e-12) break;
  }
  return { filled, avgPx: filled > 0 ? notional / filled : 0 };
}

// Mid of one market, and the bid-ask spread (percent of mid) a market order of `usd` pays: average buy minus average sell price.
// No usable `usd` (diagnostics): the spread of a $1 order. A failed fetch gives nulls and `error`: the pair is then rejected.
// Ceiling: a book shows 20 levels per side; an order larger than those rejects the pair (then fetch coarser levels, nSigFigs).
async function getSingleSpread(hyperliquid, symbol, isSpot, usd) {
  try {
    const coin = isSpot ? hyperliquid.getCoinForOrderbook(symbol, await hyperliquid.getAssetId(symbol, true)) : symbol;
    const { levels } = await hyperliquid.infoRequest(hyperliquid.buildL2BookPayload(coin), 2);
    const bid = parseFloat(levels?.[0]?.[0]?.px);
    const ask = parseFloat(levels?.[1]?.[0]?.px);
    if (!(bid > 0) || !(ask > 0)) throw new Error('Empty or invalid orderbook');
    const mid = (bid + ask) / 2;
    const orderUsd = usd >= 1 && usd < Infinity ? usd : 1, size = orderUsd / mid;
    const buy = walkBook(levels, true, Infinity, size), sell = walkBook(levels, false, 0, size);
    if (Math.min(buy.filled, sell.filled) < size * (1 - 1e-9)) throw new Error(`Visible orderbook thinner than $${orderUsd.toFixed(0)}`);
    return { symbol, isSpot, mid, spreadPercent: (buy.avgPx - sell.avgPx) / mid * 100 };
  } catch (error) {
    return { symbol, isSpot, mid: null, spreadPercent: null, error: error.message };
  }
}

/** Bid-ask spreads, for an order of `usd`, of the PERP and SPOT market of each pair, paced by config.rateLimit. */
export async function getBidAskSpreads(hyperliquid, perpSymbols, config = {}, usd) {
  const tasks = perpSymbols.flatMap(symbol => [
    () => getSingleSpread(hyperliquid, symbol, false, usd),
    () => getSingleSpread(hyperliquid, perpToSpot(symbol), true, usd)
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
