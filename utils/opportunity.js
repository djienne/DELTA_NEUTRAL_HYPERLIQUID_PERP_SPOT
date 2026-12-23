/**
 * Opportunity selection: market data -> entry filters (bid-ask spread, PERP-SPOT basis, 24h volume, 7-day average
 * funding, affordable minimum order) -> ranking by 7-day average funding.
 */
import { perpToSpot } from './symbols.js';
import { getBidAskSpreads, getPerpSpotSpreads } from './spread.js';
import { get24HourVolumes } from './volume.js';
import { getFundingRatesWithHistory } from './funding.js';
import { getMaxBidAskSpreadPercent, getOrderSizeLimits } from './risk.js';

async function getMarketData(hyperliquid, symbols, config) {
  // One metaAndAssetCtxs serves current funding and perp volume; the rest is fetched in parallel
  const metaAndAssetCtxs = await hyperliquid.infoRequest({ type: 'metaAndAssetCtxs' }, 20);
  const [bidAskSpreads, perpSpotSpreads, volumes, fundingRates] = await Promise.all([
    getBidAskSpreads(hyperliquid, symbols, config),
    getPerpSpotSpreads(hyperliquid, symbols),
    get24HourVolumes(hyperliquid, symbols, metaAndAssetCtxs),
    getFundingRatesWithHistory(hyperliquid, symbols, metaAndAssetCtxs)
  ]);
  return { bidAskSpreads, perpSpotSpreads, volumes, fundingRates };
}

/**
 * Entry filters. A pair with any missing or non-finite number is rejected (missingData), never counted as 0.
 * canAfford(symbol): whether the account can open the pair at its minimum order size.
 * @returns {{opportunities: Object[], rejected: Object<string, Object[]>}} rejected: one list per reason
 */
export function filterOpportunities(marketData, thresholds, canAfford = () => true) {
  const { maxPerpSpotSpreadPercent = 0.5, minVolumeUSDC = 75000000, minFundingRatePercent = 5 } = thresholds;
  const maxBidAskSpreadPercent = getMaxBidAskSpreadPercent(thresholds);
  const opportunities = [];
  const rejected = { bidAskSpread: [], perpSpotSpread: [], volume: [], funding: [], capital: [], missingData: [] };

  for (const funding of marketData.fundingRates) {
    const { symbol } = funding;
    const spotSymbol = perpToSpot(symbol);
    const perpBook = marketData.bidAskSpreads.find(s => !s.isSpot && s.symbol === symbol);
    const spotBook = marketData.bidAskSpreads.find(s => s.isSpot && s.symbol === spotSymbol);
    const basis = marketData.perpSpotSpreads.find(s => s.perpSymbol === symbol);
    const volume = marketData.volumes.find(v => v.perpSymbol === symbol);

    const required = {
      perpSpread: perpBook?.spreadPercent, spotSpread: spotBook?.spreadPercent, perpMid: perpBook?.mid, spotMid: spotBook?.mid,
      perpSpotSpread: basis?.spreadPercent, perpVolume: volume?.perpVolUSDC, spotVolume: volume?.spotVolUSDC
    };
    const missing = Object.keys(required).filter(key => !Number.isFinite(required[key]));
    const errors = [perpBook?.error, spotBook?.error, basis?.error, funding.error, funding.historyError].filter(Boolean);
    if (missing.length || errors.length) {
      rejected.missingData.push({ symbol, missing, errors });
      continue;
    }

    const maxBidAskSpread = Math.max(required.perpSpread, required.spotSpread);
    if (maxBidAskSpread > maxBidAskSpreadPercent) {
      rejected.bidAskSpread.push({ symbol, perpSpread: required.perpSpread, spotSpread: required.spotSpread, threshold: maxBidAskSpreadPercent });
      continue;
    }

    const perpSpotSpreadAbs = Math.abs(required.perpSpotSpread);
    if (perpSpotSpreadAbs > maxPerpSpotSpreadPercent) {
      rejected.perpSpotSpread.push({ symbol, spread: perpSpotSpreadAbs, threshold: maxPerpSpotSpreadPercent });
      continue;
    }

    const totalVolumeUSDC = required.perpVolume + required.spotVolume;
    if (totalVolumeUSDC < minVolumeUSDC) {
      rejected.volume.push({ symbol, volume: totalVolumeUSDC, threshold: minVolumeUSDC });
      continue;
    }

    // Decisions use the trailing 7-day average. It predicts the next 14 days far better than the
    // one-hour predicted rate (corr 0.53 vs 0.23 on 2y of data; see tests/check-switch-calibration.js).
    const avgFundingRate = funding.history?.count === 168 ? funding.history.avg?.annualized : null;
    if (!Number.isFinite(avgFundingRate)) {
      rejected.funding.push({ symbol, avgFunding: null, threshold: minFundingRatePercent, error: 'non-finite funding' });
      continue;
    }
    const avgFundingPercent = avgFundingRate * 100;
    if (avgFundingPercent < minFundingRatePercent) {
      rejected.funding.push({ symbol, avgFunding: avgFundingPercent, threshold: minFundingRatePercent });
      continue;
    }

    if (!canAfford(symbol)) {
      rejected.capital.push({ symbol });
      continue;
    }

    opportunities.push({
      symbol, funding, avgFundingRate, avgFundingPercent, totalVolumeUSDC, maxBidAskSpread, perpSpotSpreadAbs,
      bidAsk: { perpSpreadPercent: required.perpSpread, spotSpreadPercent: required.spotSpread }  // read by switchEdge
    });
  }
  return { opportunities, rejected };
}

/**
 * Rank by 7-day average funding, highest first. Ties are common (many coins sit at the 10.95% APY baseline), so they go
 * to the more liquid pair.
 */
export function rankOpportunities(opportunities) {
  return opportunities.sort((a, b) => {
    const fundingDiff = b.avgFundingRate - a.avgFundingRate;
    return Math.abs(fundingDiff) > 0.0001 ? fundingDiff : b.totalVolumeUSDC - a.totalVolumeUSDC;
  });
}

const REJECTION_LABELS = {
  bidAskSpread: 'Bid-Ask Spread', perpSpotSpread: 'PERP-SPOT Spread', volume: 'Volume', funding: 'Funding Rate', capital: 'Minimum Order Size', missingData: 'Missing Data'
};

function formatOpportunityReport(rejected, ranked) {
  const reasons = Object.entries(rejected).filter(([, list]) => list.length);
  const rejectedCount = reasons.reduce((sum, [, list]) => sum + list.length, 0);
  const lines = [
    'Opportunity Analysis:',
    `  Total Symbols Analyzed: ${ranked.length + rejectedCount}`,
    `  Passed Filters: ${ranked.length}`,
    `  Rejected: ${rejectedCount}`,
    ''
  ];
  if (reasons.length) {
    lines.push('Rejection Reasons:', ...reasons.map(([key, list]) =>
      `  ❌ ${REJECTION_LABELS[key]}: ${list.length} (${list.map(r => r.symbol).join(', ')})`), '');
  }
  if (!ranked.length) return [...lines, '⚠️  No valid opportunities found!'].join('\n');

  const top = ranked.slice(0, 3);
  lines.push(`Top ${top.length} Opportunities (ranked by 7d avg funding):`, '');
  top.forEach((opp, i) => lines.push(
    `${i + 1}. ${opp.symbol}:`,
    `   7d Avg Funding: ${opp.avgFundingPercent.toFixed(2)}% APY`,
    `   Current Funding: ${(opp.funding.annualizedRate * 100).toFixed(2)}% APY`,
    `   Volume: $${(opp.totalVolumeUSDC / 1e6).toFixed(1)}M`,
    `   Max Bid-Ask: ${opp.maxBidAskSpread.toFixed(3)}%`,
    `   PERP-SPOT Spread: ${opp.perpSpotSpreadAbs.toFixed(3)}%`,
    ''
  ));
  return lines.join('\n');
}

/**
 * Market scan of `symbols`: filters, ranking, `best` (null if none passes) and the printable report.
 * capitalPerLeg (USD): what one leg of a new position could use. A pair whose minimum order is larger is never `best`,
 * so the bot cannot sit flat on it, or close a good position for one it cannot open.
 */
export async function findBestOpportunities(hyperliquid, symbols, config, capitalPerLeg = Infinity) {
  const marketData = await getMarketData(hyperliquid, symbols, config);
  const { opportunities, rejected } = filterOpportunities(marketData, config.thresholds, symbol => {
    const { min, max } = getOrderSizeLimits(config, symbol);
    return Math.min(capitalPerLeg, max) >= min;
  });
  const rankedOpportunities = rankOpportunities(opportunities);
  return {
    marketData, rejected, rankedOpportunities,
    best: rankedOpportunities[0] ?? null,
    report: formatOpportunityReport(rejected, rankedOpportunities)
  };
}
