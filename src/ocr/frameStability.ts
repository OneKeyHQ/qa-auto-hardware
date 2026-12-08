/**
 * Lightweight frame-difference motion/stability detector for camera feeds.
 *
 * Replaces blind fixed delays (e.g. 1600ms / 2600ms) with active visual
 * settlement detection: samples rotated low-res grayscale frames every ~100ms
 * and resolves as soon as consecutive frames stop changing.
 */

export interface FrameStabilityOptions {
  /** Minimum delay before checking stability (ms). Gives arm/UI time to start moving. */
  minDelayMs?: number;
  /** Maximum total time to wait before giving up and proceeding (ms). */
  maxWaitMs?: number;
  /** Interval between sampled frames (ms). */
  pollIntervalMs?: number;
  /** Mean absolute grayscale diff (0-255) below which two frames are considered static. */
  diffThreshold?: number;
  /** Consecutive static intervals required before declaring settled. */
  requiredStableCount?: number;
  /** Normalized region of interest [0..1] in rotated portrait coordinates. */
  roiRatio?: { x: number; y: number; width: number; height: number };
}

export interface FrameStabilityResult {
  settled: boolean;
  elapsedMs: number;
  lastDiff: number;
  samples: number;
}

const SAMPLE_WIDTH = 90;
const SAMPLE_HEIGHT = 160;
const DEFAULT_ROI_RATIO = { x: 0.12, y: 0.22, width: 0.76, height: 0.68 };

let sharedSampleCanvas: HTMLCanvasElement | null = null;

function getSampleContext(): CanvasRenderingContext2D | null {
  if (!sharedSampleCanvas) {
    sharedSampleCanvas = document.createElement('canvas');
    sharedSampleCanvas.width = SAMPLE_WIDTH;
    sharedSampleCanvas.height = SAMPLE_HEIGHT;
  }
  return sharedSampleCanvas.getContext('2d', { willReadFrequently: true });
}

/**
 * Captures a rotated (90° CW) downscaled grayscale buffer of the video ROI.
 */
export function captureGrayscaleSample(
  video: HTMLVideoElement,
  roiRatio = DEFAULT_ROI_RATIO
): Uint8Array | null {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null;
  }
  const ctx = getSampleContext();
  if (!ctx) return null;

  ctx.save();
  ctx.clearRect(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
  ctx.translate(SAMPLE_WIDTH / 2, SAMPLE_HEIGHT / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(video, -SAMPLE_HEIGHT / 2, -SAMPLE_WIDTH / 2, SAMPLE_HEIGHT, SAMPLE_WIDTH);
  ctx.restore();

  const sx = Math.max(0, Math.floor(roiRatio.x * SAMPLE_WIDTH));
  const sy = Math.max(0, Math.floor(roiRatio.y * SAMPLE_HEIGHT));
  const sw = Math.max(1, Math.min(SAMPLE_WIDTH - sx, Math.ceil(roiRatio.width * SAMPLE_WIDTH)));
  const sh = Math.max(1, Math.min(SAMPLE_HEIGHT - sy, Math.ceil(roiRatio.height * SAMPLE_HEIGHT)));

  const imageData = ctx.getImageData(sx, sy, sw, sh).data;
  const pixelCount = sw * sh;
  const gray = new Uint8Array(pixelCount);
  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    // Fast Rec.601 luma integer approximation
    gray[i] = (imageData[p] * 77 + imageData[p + 1] * 150 + imageData[p + 2] * 29) >> 8;
  }
  return gray;
}

/**
 * Computes Mean Absolute Error (0-255) between two equal-sized grayscale samples.
 */
export function computeFrameDiff(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / len;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits until the camera view becomes visually stationary (animations/scrolls finished).
 */
export async function waitForFrameStability(
  video: HTMLVideoElement,
  options?: FrameStabilityOptions
): Promise<FrameStabilityResult> {
  const minDelayMs = Math.max(0, options?.minDelayMs ?? 300);
  const maxWaitMs = Math.max(minDelayMs + 200, options?.maxWaitMs ?? 2800);
  const pollIntervalMs = Math.max(50, options?.pollIntervalMs ?? 100);
  const diffThreshold = options?.diffThreshold ?? 2.2;
  const requiredStableCount = Math.max(1, options?.requiredStableCount ?? 2);
  const roiRatio = options?.roiRatio ?? DEFAULT_ROI_RATIO;

  const startedAt = Date.now();
  if (minDelayMs > 0) {
    await sleep(minDelayMs);
  }

  let prev = captureGrayscaleSample(video, roiRatio);
  if (!prev) {
    return { settled: false, elapsedMs: Date.now() - startedAt, lastDiff: 255, samples: 0 };
  }

  let stableCount = 0;
  let samples = 1;
  let lastDiff = 255;

  while (Date.now() - startedAt < maxWaitMs) {
    await sleep(pollIntervalMs);
    const curr = captureGrayscaleSample(video, roiRatio);
    if (!curr) {
      break;
    }
    samples += 1;
    lastDiff = computeFrameDiff(prev, curr);
    prev = curr;

    if (lastDiff <= diffThreshold) {
      stableCount += 1;
      if (stableCount >= requiredStableCount) {
        return {
          settled: true,
          elapsedMs: Date.now() - startedAt,
          lastDiff,
          samples,
        };
      }
    } else {
      stableCount = 0;
    }
  }

  return {
    settled: false,
    elapsedMs: Date.now() - startedAt,
    lastDiff,
    samples,
  };
}

/**
 * Waits for the screen to show measurable visual change relative to a pre-action
 * baseline sample (used for Act-and-Verify click confirmation).
 */
export async function waitForVisualChange(
  video: HTMLVideoElement,
  baseline: Uint8Array,
  options?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    changeThreshold?: number;
    roiRatio?: { x: number; y: number; width: number; height: number };
  }
): Promise<{ changed: boolean; maxDiff: number; elapsedMs: number }> {
  const timeoutMs = Math.max(200, options?.timeoutMs ?? 1500);
  const pollIntervalMs = Math.max(60, options?.pollIntervalMs ?? 100);
  const changeThreshold = options?.changeThreshold ?? 3.5;
  const roiRatio = options?.roiRatio ?? DEFAULT_ROI_RATIO;

  const startedAt = Date.now();
  let maxDiff = 0;

  while (Date.now() - startedAt < timeoutMs) {
    await sleep(pollIntervalMs);
    const curr = captureGrayscaleSample(video, roiRatio);
    if (!curr) continue;
    const diff = computeFrameDiff(baseline, curr);
    if (diff > maxDiff) maxDiff = diff;
    if (diff >= changeThreshold) {
      return { changed: true, maxDiff, elapsedMs: Date.now() - startedAt };
    }
  }

  return { changed: false, maxDiff, elapsedMs: Date.now() - startedAt };
}
