const MAX_AMOUNT_PAISE = 10_000_000; // ₹1,00,000.00 single-transaction upper limit

/**
 * Validates a positive monetary amount in rupees with up to 2 decimal places
 * and converts it to integer paise to avoid floating-point drift.
 */
function parseAmountToPaise(rawAmount) {
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    return null;
  }

  const num = typeof rawAmount === 'number' ? rawAmount : Number(String(rawAmount).trim());
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }

  const paise = Math.round(num * 100);
  if (paise <= 0 || Math.abs(num * 100 - paise) > 1e-6) {
    return null;
  }

  if (paise > MAX_AMOUNT_PAISE) {
    return null;
  }

  return paise;
}

function paiseToRupees(paise) {
  return Number((Number(paise) / 100).toFixed(2));
}

module.exports = { parseAmountToPaise, paiseToRupees, MAX_AMOUNT_PAISE };
