import Decimal from 'decimal.js';

// Configure high precision & HALF_EVEN rounding for financial calculations
Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN });

/**
 * Parse a decimal string/number safely into Decimal.
 * Never use binary float arithmetic for financial or price values.
 */
export function d(value) {
  if (value === null || value === undefined || value === '') {
    return new Decimal(0);
  }
  return new Decimal(String(value));
}

export function formatDecimal(value, places = 2) {
  return d(value).toFixed(places);
}

export function isMultipleOfStep(value, step) {
  const v = d(value);
  const s = d(step);
  if (s.lte(0)) return false;
  return v.mod(s).abs().lte(new Decimal('1e-12'));
}

export { Decimal };
