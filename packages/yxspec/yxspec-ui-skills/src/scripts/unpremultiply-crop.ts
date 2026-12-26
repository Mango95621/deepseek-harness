/**
 * Flatten-layer crop helpers: recover a layer's own ink and straight alpha from
 * a flattened composite P over a known background B so the asset composites
 * correctly on any other background.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/unpremultiply-crop
 */

/** Alpha values at or below this epsilon carry no reliable ink. */
export const EPS = 1e-3

/** Result of {@link unpremultiply}: RGBA bytes plus dimensions. */
export interface UnpremultipliedImage {
  /** Row-major RGBA bytes, four per pixel. */
  data: Uint8Array
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
}

/** Clamp a value into the inclusive range. */
function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value
}

/** Convert a float component to a clipped uint8 with half-up rounding. */
function toByte(value: number): number {
  return Math.trunc(clamp(value + 0.5, 0, 255))
}

/**
 * Recover straight-alpha RGBA from composite P and background B.
 * @param P - flattened RGB floats, three per pixel.
 * @param B - background RGB floats, three per pixel.
 * @param width - image width in pixels.
 * @param height - image height in pixels.
 * @returns the recovered RGBA image.
 */
export function unpremultiply(
  P: Float32Array | Float64Array,
  B: Float32Array | Float64Array,
  width: number,
  height: number,
): UnpremultipliedImage {
  const pixels = width * height
  const data = new Uint8Array(pixels * 4)
  for (let index = 0; index < pixels; index++) {
    const offset = index * 3
    const pR = P[offset] ?? 0
    const pG = P[offset + 1] ?? 0
    const pB = P[offset + 2] ?? 0
    const bR = B[offset] ?? 0
    const bG = B[offset + 1] ?? 0
    const bB = B[offset + 2] ?? 0
    const dR = Math.max(255.0 - bR, 1.0)
    const dG = Math.max(255.0 - bG, 1.0)
    const dB = Math.max(255.0 - bB, 1.0)
    const a = clamp(Math.max((pR - bR) / dR, (pG - bG) / dG, (pB - bB) / dB), 0.0, 1.0)
    let cR = 0
    let cG = 0
    let cB = 0
    if (a > EPS) {
      const inv = 1.0 - a
      cR = clamp((pR - inv * bR) / a, 0.0, 255.0)
      cG = clamp((pG - inv * bG) / a, 0.0, 255.0)
      cB = clamp((pB - inv * bB) / a, 0.0, 255.0)
    }
    const target = index * 4
    data[target] = toByte(cR)
    data[target + 1] = toByte(cG)
    data[target + 2] = toByte(cB)
    data[target + 3] = toByte(a * 255.0)
  }
  return { data, width, height }
}

/**
 * Measure quantization error by compositing the recovered RGBA back over B.
 * @param P - original flattened RGB floats.
 * @param B - background RGB floats.
 * @param rgba - recovered RGBA image.
 * @returns mean absolute composite error rounded to four decimals.
 * @param _name - parameter.
 */
export function checkRoundtrip(
  P: Float32Array | Float64Array,
  B: Float32Array | Float64Array,
  rgba: UnpremultipliedImage,
  _name = '',
): number {
  const pixels = rgba.width * rgba.height
  let total = 0
  for (let index = 0; index < pixels; index++) {
    const offset = index * 3
    const source = index * 4
    const alpha = (rgba.data[source + 3] ?? 0) / 255.0
    const inv = 1.0 - alpha
    for (let channel = 0; channel < 3; channel++) {
      const recomposed = alpha * (rgba.data[source + channel] ?? 0) + inv * (B[offset + channel] ?? 0)
      total += Math.abs(recomposed - (P[offset + channel] ?? 0))
    }
  }
  const err = total / (pixels * 3)
  return Math.round(err * 10000) / 10000
}
