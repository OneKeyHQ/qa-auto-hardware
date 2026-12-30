/**
 * MCP Tool: calibrate-homography
 * Fits and persists a 4-point (or N>=4 point) planar Homography calibration
 * mapping 1080x1920 camera reference pixels to physical mechanical arm (X, Y) mm,
 * and pushes it directly into the live CameraPanel HUD and localStorage.
 */

import { z } from 'zod';
import { getArmState, syncCalibrationToRenderer } from '../state';
import {
  fitHomographyCalibration,
  type CalibrationPointPair,
  type HomographyCalibration,
} from '../../../src/ocr/homography';

export const calibrateHomographySchema = z.object({
  deviceTestSetId: z
    .enum(['pro', 'pro2', 'neo'])
    .optional()
    .default('neo')
    .describe('Target device test set to calibrate (default: neo)'),
  pairs: z
    .array(
      z.object({
        pixel: z.object({
          x: z.number().min(0).max(1080),
          y: z.number().min(0).max(1920),
        }),
        arm: z.object({
          x: z.number().min(0).max(350),
          y: z.number().min(0).max(250),
        }),
        label: z.string().optional(),
      })
    )
    .optional()
    .describe('At least 4 (pixel in 1080x1920, arm in mm) correspondences'),
  viewPosition: z
    .object({ x: z.number().min(0), y: z.number().min(0) })
    .optional()
    .describe('Camera viewing position (X, Y) in mm when pixels were measured (defaults to current arm position)'),
  clear: z
    .boolean()
    .optional()
    .default(false)
    .describe('If true, clears the saved calibration for this device'),
});

export type CalibrateHomographyInput = z.infer<typeof calibrateHomographySchema>;

export interface CalibrateHomographyOutput {
  success: boolean;
  message: string;
  deviceTestSetId: 'pro' | 'pro2' | 'neo';
  rmsErrorMm?: number;
  pairsCount?: number;
  viewPosition?: { x: number; y: number };
  calibration?: HomographyCalibration | null;
}

export async function executeCalibrateHomography(
  input: CalibrateHomographyInput
): Promise<CalibrateHomographyOutput> {
  const device = input.deviceTestSetId;

  if (input.clear) {
    await syncCalibrationToRenderer(device, null);
    return {
      success: true,
      message: `Cleared saved Homography calibration for ${device}.`,
      deviceTestSetId: device,
      calibration: null,
    };
  }

  const pairs: CalibrationPointPair[] = input.pairs ?? [];
  if (pairs.length < 4) {
    return {
      success: false,
      message: `Need at least 4 calibration point pairs (received ${pairs.length}).`,
      deviceTestSetId: device,
    };
  }

  const arm = getArmState();
  const viewPosition = input.viewPosition ?? { x: arm.currentX, y: arm.currentY };
  const fitted = fitHomographyCalibration(device, pairs, viewPosition);
  if (!fitted) {
    return {
      success: false,
      message: 'Failed to fit Homography matrix (points may be collinear or degenerate).',
      deviceTestSetId: device,
    };
  }

  const synced = await syncCalibrationToRenderer(device, fitted);
  if (!synced) {
    return {
      success: false,
      message: 'Fitted Homography but failed to sync to renderer window.',
      deviceTestSetId: device,
      rmsErrorMm: fitted.rmsErrorMm,
      pairsCount: fitted.pairs.length,
      viewPosition: fitted.viewPosition,
      calibration: fitted,
    };
  }

  return {
    success: true,
    message: `Saved ${device} Homography calibration (${fitted.pairs.length} pts, RMS=${fitted.rmsErrorMm}mm, view=(${viewPosition.x},${viewPosition.y})).`,
    deviceTestSetId: device,
    rmsErrorMm: fitted.rmsErrorMm,
    pairsCount: fitted.pairs.length,
    viewPosition: fitted.viewPosition,
    calibration: fitted,
  };
}
