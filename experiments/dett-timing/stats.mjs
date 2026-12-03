// stats.mjs: the summary statistics of the Stage 6 timing check (#20).
//
// p50 is Python's statistics.median and p5/p95 are statistics.quantiles(values, n=20) with its default
// 'exclusive' method, computed in the same order of float operations, so the numbers reproduce the hand-run
// prototype behind #19's 1.6.7 rows.

function sortedFinite(values) {
  const sorted = Array.from(values);
  for (const v of sorted) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError('stats: every value must be a finite number');
  }
  return sorted.sort((a, b) => a - b);
}

function medianOfSorted(s) {
  const n = s.length;
  if (n === 0) return null;
  const h = n >> 1;
  return n % 2 === 1 ? s[h] : (s[h - 1] + s[h]) / 2;
}

// statistics.quantiles(data, n, method='exclusive')[i - 1] over already sorted data. One value gives itself
// (as Python 3.13 does); no value gives null.
function quantileOfSorted(s, i, n) {
  const ld = s.length;
  if (ld === 0) return null;
  if (ld === 1) return s[0];
  const m = ld + 1;
  let j = Math.floor((i * m) / n);
  if (j < 1) j = 1;
  else if (j > ld - 1) j = ld - 1;
  const delta = i * m - j * n;
  return (s[j - 1] * (n - delta) + s[j] * delta) / n;
}

export function median(values) {
  return medianOfSorted(sortedFinite(values));
}

export function quantileExclusive(values, i, n) {
  if (!Number.isInteger(n) || n < 2 || !Number.isInteger(i) || i < 1 || i >= n) throw new RangeError('stats: need 1 <= i < n');
  return quantileOfSorted(sortedFinite(values), i, n);
}

/** { count, min, p5, p50, p95, max, spread = p95 - p5 }; every statistic is null when there is no value. */
export function summarize(values) {
  const s = sortedFinite(values);
  if (s.length === 0) return { count: 0, min: null, p5: null, p50: null, p95: null, max: null, spread: null };
  const p5 = quantileOfSorted(s, 1, 20);
  const p95 = quantileOfSorted(s, 19, 20);
  return { count: s.length, min: s[0], p5, p50: medianOfSorted(s), p95, max: s[s.length - 1], spread: p95 - p5 };
}
