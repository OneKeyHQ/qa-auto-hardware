/**
 * Planar 2D Homography calibration between camera pixels (u, v) and mechanical
 * arm millimeter coordinates (X, Y).
 *
 * All pixel coordinates are stored normalized to the 1080x1920 reference
 * portrait frame so calibration stays valid even if getUserMedia switches
 * between 720p and 1080p.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface CalibrationPointPair {
  /** Pixel position in 1080x1920 reference portrait coordinates */
  pixel: Point2D;
  /** Mechanical arm physical position in millimeters */
  arm: Point2D;
  label?: string;
}

export interface HomographyCalibration {
  deviceTestSetId: 'pro' | 'pro2' | 'neo';
  /** Row-major 3x3 matrix mapping reference pixel (1080x1920) -> arm (mm) */
  matrix: [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
  /** Row-major inverse 3x3 matrix mapping arm (mm) -> reference pixel (1080x1920) */
  inverseMatrix: [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
  /** Calibration pairs used to fit the matrix */
  pairs: CalibrationPointPair[];
  /** RMS reprojection error in millimeters */
  rmsErrorMm: number;
  /** Arm position at which the camera frame was captured when calibrating */
  viewPosition: Point2D;
  updatedAt: string;
}

export const CALIBRATION_REFERENCE_FRAME = { width: 1080, height: 1920 } as const;
const STORAGE_KEY_PREFIX = 'qa-auto-hw:homography-calibration:v1:';

/**
 * Converts a pixel coordinate from actual frame dimensions to the 1080x1920 reference space.
 */
export function toReferencePixel(
  point: Point2D,
  frameWidth: number,
  frameHeight: number
): Point2D {
  if (frameWidth <= 0 || frameHeight <= 0) return point;
  return {
    x: (point.x * CALIBRATION_REFERENCE_FRAME.width) / frameWidth,
    y: (point.y * CALIBRATION_REFERENCE_FRAME.height) / frameHeight,
  };
}

/**
 * Converts a 1080x1920 reference pixel coordinate to actual frame dimensions.
 */
export function fromReferencePixel(
  point: Point2D,
  frameWidth: number,
  frameHeight: number
): Point2D {
  if (frameWidth <= 0 || frameHeight <= 0) return point;
  return {
    x: (point.x * frameWidth) / CALIBRATION_REFERENCE_FRAME.width,
    y: (point.y * frameHeight) / CALIBRATION_REFERENCE_FRAME.height,
  };
}

/**
 * Solves A * x = b using Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, idx) => [...row, b[idx]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(M[row][col]);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = row;
      }
    }
    if (maxAbs < 1e-10) {
      return null;
    }
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) {
      M[col][j] /= pivot;
    }
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = M[row][col];
      if (Math.abs(factor) < 1e-12) continue;
      for (let j = col; j <= n; j++) {
        M[row][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => row[n]);
}

function invert3x3(
  m: readonly [number, number, number, number, number, number, number, number, number]
): [number, number, number, number, number, number, number, number, number] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  return [
    A * invDet, D * invDet, G * invDet,
    B * invDet, E * invDet, H * invDet,
    C * invDet, F * invDet, I * invDet,
  ];
}

export function applyHomographyMatrix(
  m: readonly [number, number, number, number, number, number, number, number, number],
  pt: Point2D
): Point2D | null {
  const w = m[6] * pt.x + m[7] * pt.y + m[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  const x = (m[0] * pt.x + m[1] * pt.y + m[2]) / w;
  const y = (m[3] * pt.x + m[4] * pt.y + m[5]) / w;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * Fits a 3x3 planar homography from >= 4 (pixel -> arm) point correspondences
 * using normalized Direct Linear Transform / least-squares normal equations.
 */
export function fitHomographyCalibration(
  deviceTestSetId: 'pro' | 'pro2' | 'neo',
  pairs: CalibrationPointPair[],
  viewPosition: Point2D
): HomographyCalibration | null {
  if (pairs.length < 4) return null;

  // Build design matrix M (2N x 8) and RHS r (2N) for h8 = 1:
  // x' = (h0*u + h1*v + h2) / (h6*u + h7*v + 1)
  // y' = (h3*u + h4*v + h5) / (h6*u + h7*v + 1)
  const rowsA: number[][] = [];
  const rhs: number[] = [];

  for (const { pixel, arm } of pairs) {
    const u = pixel.x;
    const v = pixel.y;
    const X = arm.x;
    const Y = arm.y;
    rowsA.push([u, v, 1, 0, 0, 0, -X * u, -X * v]);
    rhs.push(X);
    rowsA.push([0, 0, 0, u, v, 1, -Y * u, -Y * v]);
    rhs.push(Y);
  }

  // Normal equations: (A^T A) h = A^T b
  const AtA: number[][] = Array.from({ length: 8 }, () => Array(8).fill(0));
  const Atb: number[] = Array(8).fill(0);
  for (let r = 0; r < rowsA.length; r++) {
    const row = rowsA[r];
    const bVal = rhs[r];
    for (let i = 0; i < 8; i++) {
      Atb[i] += row[i] * bVal;
      for (let j = 0; j < 8; j++) {
        AtA[i][j] += row[i] * row[j];
      }
    }
  }

  const h = solveLinearSystem(AtA, Atb);
  if (!h) return null;

  const matrix: HomographyCalibration['matrix'] = [
    h[0], h[1], h[2],
    h[3], h[4], h[5],
    h[6], h[7], 1,
  ];
  const inverseMatrix = invert3x3(matrix);
  if (!inverseMatrix) return null;

  // Compute RMS reprojection error in mm.
  let sqErrSum = 0;
  for (const { pixel, arm } of pairs) {
    const projected = applyHomographyMatrix(matrix, pixel);
    if (!projected) return null;
    const dx = projected.x - arm.x;
    const dy = projected.y - arm.y;
    sqErrSum += dx * dx + dy * dy;
  }
  const rmsErrorMm = Math.sqrt(sqErrSum / pairs.length);
  if (!Number.isFinite(rmsErrorMm)) return null;

  return {
    deviceTestSetId,
    matrix,
    inverseMatrix,
    pairs: pairs.map((p) => ({
      pixel: { x: p.pixel.x, y: p.pixel.y },
      arm: { x: p.arm.x, y: p.arm.y },
      label: p.label,
    })),
    rmsErrorMm: Math.round(rmsErrorMm * 100) / 100,
    viewPosition: { x: viewPosition.x, y: viewPosition.y },
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Maps a pixel coordinate in the current camera frame to rounded arm coordinates (mm).
 */
export function mapFramePixelToArm(
  calibration: HomographyCalibration,
  pixel: Point2D,
  frameWidth: number,
  frameHeight: number
): Point2D | null {
  const refPx = toReferencePixel(pixel, frameWidth, frameHeight);
  const arm = applyHomographyMatrix(calibration.matrix, refPx);
  if (!arm) return null;
  const x = Math.round(arm.x);
  const y = Math.round(arm.y);
  // Sanity bounds for the physical gantry (0..350mm)
  if (x < 0 || x > 350 || y < 0 || y > 250) return null;
  return { x, y };
}

/**
 * Maps a mechanical arm coordinate (mm) back to pixel coordinates in the current camera frame.
 */
export function mapArmToFramePixel(
  calibration: HomographyCalibration,
  arm: Point2D,
  frameWidth: number,
  frameHeight: number
): Point2D | null {
  const refPx = applyHomographyMatrix(calibration.inverseMatrix, arm);
  if (!refPx) return null;
  return fromReferencePixel(refPx, frameWidth, frameHeight);
}

export function loadHomographyCalibration(
  deviceTestSetId: 'pro' | 'pro2' | 'neo'
): HomographyCalibration | null {
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}${deviceTestSetId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as HomographyCalibration;
    if (
      !parsed
      || !Array.isArray(parsed.matrix)
      || parsed.matrix.length !== 9
      || !Array.isArray(parsed.inverseMatrix)
      || parsed.inverseMatrix.length !== 9
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveHomographyCalibration(calibration: HomographyCalibration): void {
  try {
    localStorage.setItem(
      `${STORAGE_KEY_PREFIX}${calibration.deviceTestSetId}`,
      JSON.stringify(calibration)
    );
  } catch (err) {
    console.warn('[homography] Failed to save calibration:', err);
  }
}

export function clearHomographyCalibration(deviceTestSetId: 'pro' | 'pro2' | 'neo'): void {
  try {
    localStorage.removeItem(`${STORAGE_KEY_PREFIX}${deviceTestSetId}`);
  } catch (err) {
    console.warn('[homography] Failed to clear calibration:', err);
  }
}
