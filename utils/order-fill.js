export class UnknownOrderOutcomeError extends Error {
  constructor(message, context = {}) {
    super(message);
    this.name = 'UnknownOrderOutcomeError';
    this.context = context;
    this.isUnknownOrderOutcome = true;
  }
}

const orderStatus = result => result?.response?.data?.statuses?.[0] ?? {};

export const getFilledStatus = result => orderStatus(result).filled ?? null;

/**
 * One view of an order, from a Promise.allSettled entry or a plain reply. rejected: the request itself threw (its
 * outcome may be unknown, only the chain can tell). A complete fill is at least minFillRatio of requestedSize.
 */
export function normalizeOrderOutcome(input, { requestedSize, minFillRatio = 0.999 }) {
  if (input?.status === 'rejected') {
    return { result: null, rejected: true, filled: null, fillSize: 0, fillPrice: null, isCompleteFill: false,
      error: input.reason?.message || String(input.reason) };
  }
  const result = input?.status === 'fulfilled' ? input.value : input;
  const filled = getFilledStatus(result);
  const fillSize = parseFloat(filled?.totalSz) || 0;
  return { result, rejected: false, filled, fillSize, fillPrice: filled ? parseFloat(filled.avgPx) : null,
    isCompleteFill: Boolean(filled) && fillSize >= requestedSize * minFillRatio, error: orderStatus(result).error ?? null };
}

/** The outcome of a reply that must be a complete fill; throws otherwise. */
export function assertCompleteFill(result, requestedSize, minFillRatio) {
  const outcome = normalizeOrderOutcome(result, { requestedSize, minFillRatio });
  if (!outcome.filled) throw new Error(outcome.error || 'Order was not filled');
  if (!outcome.isCompleteFill) {
    throw new Error(`Order filled ${outcome.fillSize}/${requestedSize}, below ${(minFillRatio * 100).toFixed(2)}% threshold`);
  }
  return outcome;
}

export function getSizeMismatchPercent(sizeA, sizeB) {
  const denominator = Math.max(Math.abs(sizeA), Math.abs(sizeB));
  if (denominator === 0) {
    return 0;
  }

  return (Math.abs(sizeA - sizeB) / denominator) * 100;
}

export function getKnownFee(result) {
  const filled = getFilledStatus(result);
  const candidates = [
    filled?.fee,
    filled?.feeUsd
  ];

  for (const value of candidates) {
    const parsed = parseFloat(value);
    if (Number.isFinite(parsed)) {
      return Math.abs(parsed);
    }
  }

  return null;
}

export function getOrderFees(...results) {
  return results.reduce((sum, result) => sum + (getKnownFee(result) ?? 0), 0);
}
