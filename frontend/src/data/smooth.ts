/**
 * Gaussian-weighted moving average, the smoothing the original atl-pd-data
 * tool used for its daily-crime graphs: each day is the weighted mean of its
 * neighbours with weight exp(-(distance / radius)^2 / 2).
 *
 * Weights are normalized over the days that exist, so the result stays in
 * "incidents per day" and the ends of the series (and the edges of a gap in
 * the data) are not dragged toward zero.
 */
export function gaussianSmooth(
  values: ArrayLike<number>,
  radius: number,
  /** Per day, 0 where there is no data at all: such days come out NaN and are not averaged in. */
  covered?: ArrayLike<number>,
): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (radius <= 0) {
    for (let i = 0; i < n; i++) out[i] = covered && !covered[i] ? NaN : values[i];
    return out;
  }
  const reach = Math.ceil(radius * 3);
  const weights = new Float64Array(reach + 1);
  for (let d = 0; d <= reach; d++) weights[d] = Math.exp(-((d / radius) ** 2) / 2);
  // The direct sum costs n * reach; past a few dozen days of reach (a long
  // range smoothed by months) the same convolution through an FFT is far quicker.
  if (reach > DIRECT_REACH && n > 1) return smoothByFft(values, weights, covered, out);
  for (let i = 0; i < n; i++) {
    if (covered && !covered[i]) {
      out[i] = NaN;
      continue;
    }
    let sum = 0;
    let wsum = 0;
    const lo = Math.max(0, i - reach);
    const hi = Math.min(n - 1, i + reach);
    for (let j = lo; j <= hi; j++) {
      if (covered && !covered[j]) continue;
      const w = weights[Math.abs(j - i)];
      sum += values[j] * w;
      wsum += w;
    }
    out[i] = sum / wsum;
  }
  return out;
}

/** Largest reach (days) summed directly. */
const DIRECT_REACH = 32;

/**
 * gaussianSmooth's weighted mean as two convolutions, of the covered values
 * and of the coverage itself (the weight that exists around each day),
 * divided. Exact, not an approximation: it differs from the direct sum only by
 * float rounding. The kernel and coverage transforms depend only on the series
 * length, radius and mask, so the chart's per-category calls share them.
 */
function smoothByFft(
  values: ArrayLike<number>,
  weights: Float64Array,
  covered: ArrayLike<number> | undefined,
  out: Float64Array,
): Float64Array {
  const n = values.length;
  const reach = weights.length - 1;
  // Long enough that the circular convolution never wraps one end onto the other.
  let size = 1;
  while (size < n + reach + 1) size <<= 1;

  const kernel = kernelSpectrum(weights, size);
  const wsum = weightSums(kernel, n, covered);

  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let negative = false;
  for (let i = 0; i < n; i++) {
    const v = covered && !covered[i] ? 0 : values[i];
    if (v < 0) negative = true;
    re[i] = v;
  }
  convolve(re, im, kernel);
  for (let i = 0; i < n; i++) {
    if (covered && !covered[i]) {
      out[i] = NaN;
      continue;
    }
    const v = re[i] / wsum[i];
    // Rounding can leave a hair below zero where every neighbour is 0.
    out[i] = negative || v > 0 ? v : 0;
  }
  return out;
}

let lastKernel: { weights: Float64Array; spectrum: Float64Array } | null = null;

/** Transform of the kernel, laid out symmetrically around index 0; real, as the kernel is even. */
function kernelSpectrum(weights: Float64Array, size: number): Float64Array {
  const cached = lastKernel;
  if (cached && cached.spectrum.length === size && sameValues(cached.weights, weights)) return cached.spectrum;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re[0] = weights[0];
  for (let d = 1; d < weights.length; d++) re[d] = re[size - d] = weights[d];
  fft(re, im, false);
  lastKernel = { weights, spectrum: re };
  return re;
}

let lastSums: { kernel: Float64Array; n: number; covered: ArrayLike<number> | undefined; sums: Float64Array } | null =
  null;

/**
 * Per day, the total weight of the days around it that have data. Cached by
 * the mask's identity, which assumes a caller never changes a mask in place
 * (the chart builds a new one for each range).
 */
function weightSums(kernel: Float64Array, n: number, covered: ArrayLike<number> | undefined): Float64Array {
  const cached = lastSums;
  if (cached && cached.kernel === kernel && cached.n === n && cached.covered === covered) return cached.sums;
  const re = new Float64Array(kernel.length);
  const im = new Float64Array(kernel.length);
  for (let i = 0; i < n; i++) re[i] = covered && !covered[i] ? 0 : 1;
  convolve(re, im, kernel);
  const sums = re.subarray(0, n);
  lastSums = { kernel, n, covered, sums };
  return sums;
}

/** Circular convolution of (re, im) with a kernel given by its real spectrum, in place. */
function convolve(re: Float64Array, im: Float64Array, spectrum: Float64Array) {
  fft(re, im, false);
  for (let k = 0; k < spectrum.length; k++) {
    re[k] *= spectrum[k];
    im[k] *= spectrum[k];
  }
  fft(re, im, true);
}

function sameValues(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const twiddleCache = new Map<number, { cos: Float64Array; sin: Float64Array }>();

/** cos and sin of 2πk/size for k < size/2, each computed directly (repeated rotation drifts). */
function twiddles(size: number) {
  let t = twiddleCache.get(size);
  if (!t) {
    const half = size >> 1;
    t = { cos: new Float64Array(half), sin: new Float64Array(half) };
    for (let k = 0; k < half; k++) {
      t.cos[k] = Math.cos((2 * Math.PI * k) / size);
      t.sin[k] = Math.sin((2 * Math.PI * k) / size);
    }
    twiddleCache.set(size, t);
  }
  return t;
}

/** In-place iterative radix-2 FFT (length a power of two); `inverse` also divides by the length. */
function fft(re: Float64Array, im: Float64Array, inverse: boolean) {
  const size = re.length;
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  const { cos, sin } = twiddles(size);
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= size; len <<= 1) {
    const half = len >> 1;
    const step = size / len;
    for (let k = 0; k < half; k++) {
      const cr = cos[k * step];
      const ci = sign * sin[k * step];
      for (let a = k; a < size; a += len) {
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < size; i++) {
      re[i] /= size;
      im[i] /= size;
    }
  }
}

/** Smoothing radii (days) the chart can offer. */
const SMOOTHING_RADII = [3, 7, 14, 30, 60, 90, 180, 365];

/**
 * The three radii to offer when each pixel of the chart spans `daysPerPx` days: the smallest
 * that reach at least one pixel, since anything narrower blurs nothing you can see.
 */
export function smoothingChoices(daysPerPx: number): number[] {
  const first = SMOOTHING_RADII.findIndex((r) => r >= daysPerPx);
  const start = first < 0 ? SMOOTHING_RADII.length - 3 : Math.min(first, SMOOTHING_RADII.length - 3);
  return SMOOTHING_RADII.slice(start, start + 3);
}

/**
 * The radius "Auto" uses: about three pixels' worth, so day-to-day noise is evened out at any
 * zoom; none for a month or less, where each day is worth seeing.
 */
export function autoSmoothing(days: number, daysPerPx: number): number {
  if (days <= 31) return 0;
  return SMOOTHING_RADII.find((r) => r >= 3 * daysPerPx) ?? SMOOTHING_RADII[SMOOTHING_RADII.length - 1];
}

/** Tick values for an axis from 0 to at least `max`, on round numbers. */
export function niceTicks(max: number, target = 4): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / target;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  const ticks: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}
