/**
 * Free PERP / SPOT USDC, and the transfer that restores 50/50 (hyperliquid.transferUsdc).
 */
export async function getBalances(hyperliquid, user = null) {
  user = user || hyperliquid.wallet;
  if (!user) throw new Error('User address required');
  const [perpState, spotState] = await Promise.all([
    hyperliquid.infoRequest({ type: 'clearinghouseState', user }, 2),
    hyperliquid.infoRequest({ type: 'spotClearinghouseState', user }, 2)
  ]);
  const perpBalance = parseFloat(perpState.withdrawable || '0');
  const spotBalance = parseFloat((spotState.balances || []).find(b => b.coin === 'USDC')?.total || '0');
  return { perpBalance, spotBalance, totalBalance: perpBalance + spotBalance };
}

// uneven: |PERP - SPOT| > maxPct % of the total (10 = 50/50 +-5 points), and at least 1 USDC to move.
export function rebalanceNeeded({ perpBalance, spotBalance, totalBalance }, maxPct) {
  const imbalancePercent = totalBalance > 0 ? Math.abs(perpBalance - spotBalance) / totalBalance * 100 : 0;
  const amount = Math.abs(perpBalance - spotBalance) / 2;
  return { uneven: imbalancePercent > maxPct && amount >= 1, amount, fromPerpToSpot: perpBalance > spotBalance };
}

/**
 * Bring the free USDC back to 50/50 if it is off by more than maxPct %, and return the balances.
 * Throws if the transfer fails or does not show in the balances; the next call starts again from what the account holds.
 */
export async function balanceAccounts(hyperliquid, maxPct, settleMs = 2000) {
  const balances = await getBalances(hyperliquid);
  const { uneven, amount, fromPerpToSpot } = rebalanceNeeded(balances, maxPct);
  if (!uneven) return balances;
  await hyperliquid.transferUsdc(amount, fromPerpToSpot);
  await new Promise(resolve => setTimeout(resolve, settleMs));
  const after = await getBalances(hyperliquid);
  console.log(`[Balance] Moved ${amount.toFixed(2)} USDC from ${fromPerpToSpot ? 'PERP to SPOT' : 'SPOT to PERP'}: ` +
    `PERP $${after.perpBalance.toFixed(2)} | SPOT $${after.spotBalance.toFixed(2)}`);
  if (rebalanceNeeded(after, maxPct).uneven) throw new Error('the transfer does not show in the balances yet');
  return after;
}
