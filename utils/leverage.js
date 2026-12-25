/**
 * Leverage and margin of an isolated perp (the bot uses 1x). Hyperliquid answers HTTP 200 with the error in the body, so the
 * status and every per-action status are checked: opening at a leftover 20x would liquidate the short on a ~5% move.
 * A timeout is a plain error (no unknownOnTimeout), so it cannot block the hedge fallback close.
 */
async function perpAction(hyperliquid, coin, type, fields) {
  if (!hyperliquid.wallet || !hyperliquid.signer) {
    throw new Error(`Wallet and private key required for ${type}`);
  }
  const action = { type, asset: await hyperliquid.getAssetId(coin, false), ...fields };  // the field order is signed
  const result = await hyperliquid.postAction(action, hyperliquid.nextNonce?.() ?? Date.now());
  const error = result?.status !== 'ok' ? JSON.stringify(result?.response ?? result)
    : result.response?.data?.statuses?.find?.(s => s?.error)?.error;
  if (error) throw new Error(`${type} rejected for ${coin}: ${error}`);
  return result;
}

export const updateLeverage = (hyperliquid, coin, leverage, isCross = false) =>
  perpAction(hyperliquid, coin, 'updateLeverage', { isCross, leverage });

export const setLeverageTo1x = (hyperliquid, coin, isCross = false) => updateLeverage(hyperliquid, coin, 1, isCross);

/** Move `usd` of free PERP USDC into the isolated margin of a position (negative: back out). */
export const addIsolatedMargin = (hyperliquid, coin, usd) =>
  perpAction(hyperliquid, coin, 'updateIsolatedMargin', { isBuy: true, ntli: Math.trunc(usd * 1e6) });
