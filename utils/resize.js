/**
 * Keep a held pair at its opening proportions: each leg 95% of half the equity, the short's margin at 1x. A price move changes
 * both, and a rise eats the margin: a 1x short is liquidated at about +71% (PURR), +90% (HYPE) or +98% (BTC).
 * Both legs always change by the same amount and every step starts from a new account read, so an interrupted resize leaves a
 * hedged pair, and the next cycle finishes it. It uses the free USDC of each side: when
 * one side is short, bot.js moves USDC to it and calls again.
 */
import { addIsolatedMargin } from './leverage.js';
import { getBalances } from './balance.js';
import { getPerpPositions, getSpotBalances } from './positions.js';
import { assertCompleteFill, getKnownFee } from './order-fill.js';
import { getMinFillRatio, getOrderSizeLimits, getTakerFees } from './risk.js';
import { legSize, sendLeg } from './trade.js';

const DONE = 0.1;  // a resize that has started goes on until the pair is within 10% of its proportions

// The held pair in USD: notional of a leg and its target, the short's margin (PnL included), the usable free USDC of each side
async function readPair(hyperliquid, { perpSymbol, spotSymbol }, config) {
  const [[perp], [spot], free] = await Promise.all([
    getPerpPositions(hyperliquid, null, { managedPerpSymbols: [perpSymbol] }),
    getSpotBalances(hyperliquid, null, { managedSpotSymbols: [spotSymbol] }),
    getBalances(hyperliquid)
  ]);
  const price = perp?.positionValue / perp?.size;
  const equity = perp?.marginUsed + spot?.total * price + free.totalBalance;
  if (!Number.isFinite(equity)) throw new Error(`Cannot read the ${perpSymbol} pair to resize it`);
  const usable = (config.trading?.balanceUtilizationPercent || 95) / 100;
  return { price, perpSize: perp.size, spotSize: spot.total, notional: perp.positionValue, margin: perp.marginUsed,
    target: Math.min(equity / 2 * usable, getOrderSizeLimits(config, perpSymbol).max),
    perpFree: free.perpBalance * usable, spotFree: free.spotBalance * usable };
}

// What a price move of `move` does to a full pair: down, the legs shrink to (1 - move) of the target; up, the margin falls to
// (1 - move) while the notional grows to (1 + move).
export const isOff = ({ notional, target, margin }, move) =>
  notional < (1 - move) * target || margin < (1 - move) / (1 + move) * notional;

// Break-even price after a size change: carries the realized PnL, so closing at the end reports the whole position's PnL
const breakEven = (entry, size, newSize, price) =>
  Number.isFinite(entry) ? (entry * size + price * (newSize - size)) / newSize : null;

// Grow (usd > 0) or shrink both legs together. Nothing is sent if either order would be below the $10 minimum.
async function tradeBothLegs(hyperliquid, position, config, pair, usd) {
  const { perpSymbol, spotSymbol } = position;
  const grow = usd > 0, sign = grow ? 1 : -1, fees = getTakerFees(config);
  const perpQty = await legSize(hyperliquid, perpSymbol, false, Math.abs(usd) / pair.price);
  // The spot follows the short's new size, as at an opening: a buy pays its fee in the token
  const spotGap = Math.max(0, sign * (pair.perpSize + sign * perpQty - pair.spotSize));
  const spotQty = await legSize(hyperliquid, spotSymbol, true, grow ? spotGap / (1 - fees.spot) : spotGap);
  if (!perpQty || !spotQty) return null;

  const replies = await Promise.allSettled([
    sendLeg(hyperliquid, config, perpSymbol, grow ? 'sell' : 'buy', perpQty, false, !grow),
    sendLeg(hyperliquid, config, spotSymbol, grow ? 'buy' : 'sell', spotQty, true)
  ]);
  const [perp, spot] = [perpQty, spotQty].map((qty, i) => assertCompleteFill(replies[i], qty, getMinFillRatio(config)));
  const after = await readPair(hyperliquid, position, config);
  console.log(`[Resize] ${perpSymbol}: legs ${pair.perpSize} -> ${after.perpSize} PERP, ${pair.spotSize} -> ${after.spotSize} SPOT`);
  const estimate = (fill, rate) => getKnownFee(fill.result) === null ? fill.fillSize * fill.fillPrice * rate : 0;
  return { ...position,
    perpSize: after.perpSize, spotSize: after.spotSize, positionValue: after.notional,
    perpEntryPrice: breakEven(position.perpEntryPrice, position.perpSize, after.perpSize, perp.fillPrice),
    spotEntryPrice: breakEven(position.spotEntryPrice, position.spotSize, after.spotSize, spot.fillPrice),
    openFeesActual: (position.openFeesActual ?? 0) + (getKnownFee(perp.result) ?? 0) + (getKnownFee(spot.result) ?? 0),
    openFeesEstimated: (position.openFeesEstimated ?? 0) + estimate(perp, fees.perp) + estimate(spot, fees.spot) };
}

/**
 * Resize `position` once the price has moved it by config.risk.resizeMovePercent, or go on if `resuming`. save(position) is
 * called after each trade. A failed order throws: the hedge check of the next cycle repairs the legs.
 * @returns {Promise<boolean>} true while the pair is still off (its free USDC is on the wrong side)
 */
export async function resizePosition(hyperliquid, position, config, { resuming = false, save }) {
  let pair = await readPair(hyperliquid, position, config);
  if (!isOff(pair, resuming ? DONE : (config.risk?.resizeMovePercent ?? 25) / 100)) return false;
  console.log(`[Resize] ${position.symbol}: leg $${pair.notional.toFixed(2)} (target $${pair.target.toFixed(2)}), ` +
    `margin $${pair.margin.toFixed(2)}`);
  const trade = async usd => {
    const resized = await tradeBothLegs(hyperliquid, position, config, pair, usd);
    if (resized) save(position = resized);
    pair = await readPair(hyperliquid, position, config);
  };

  if (pair.notional > pair.target) await trade(pair.target - pair.notional);
  // 2% above 1x: the exchange releases no margin below 1x at its own mark price
  const margin = Math.min(pair.notional * 1.02 - pair.margin, pair.perpFree);
  if (Math.abs(margin) >= 1) {
    try {
      await addIsolatedMargin(hyperliquid, position.perpSymbol, margin);
    } catch (error) {
      console.error(`[Resize] ⚠️  ${error.message}`);  // the pair stays hedged; retried next cycle
    }
    pair = await readPair(hyperliquid, position, config);
  }
  const room = Math.min(pair.target - pair.notional, pair.perpFree, pair.spotFree);
  if (room > 0) await trade(room);
  return isOff(pair, DONE);
}
