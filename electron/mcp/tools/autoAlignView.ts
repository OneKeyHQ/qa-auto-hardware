/**
 * MCP Tool: auto-align-view
 * Uses real-time OCR with safe Z=0 horizontal probe motion to automatically
 * measure camera pixels-per-mm scale and center the hardware wallet screen in
 * the camera frame without touching the screen.
 */

import { z } from 'zod';
import {
  buildArmApiUrl,
  captureFrame,
  getArmState,
  runScreenScan,
  updateArmState,
  waitForScreenStable,
} from '../state';
import { matchTargetTextBox, type OcrBoxItem } from '../../../src/ocr/pageNavigator';

export const autoAlignViewSchema = z.object({
  deviceTestSetId: z
    .enum(['pro', 'pro2', 'neo'])
    .optional()
    .default('neo')
    .describe('Device type (default: neo)'),
  probeStepMm: z
    .number()
    .int()
    .min(5)
    .max(20)
    .optional()
    .default(10)
    .describe('Safe Z=0 horizontal probe distance in mm to measure px/mm scale (default: 10)'),
  maxAdjustMm: z
    .number()
    .int()
    .min(5)
    .max(50)
    .optional()
    .default(35)
    .describe('Maximum allowed single-pass horizontal correction in mm (default: 35)'),
  anchorText: z
    .string()
    .optional()
    .describe('Optional specific screen text to center horizontally (defaults to centroid of all screen boxes)'),
  returnFrame: z
    .boolean()
    .optional()
    .default(true)
    .describe('Whether to capture and return a frame after aligning (default: true)'),
});

export type AutoAlignViewInput = z.infer<typeof autoAlignViewSchema>;

export interface AutoAlignViewOutput {
  success: boolean;
  message: string;
  initialPosition: { x: number; y: number };
  alignedPosition: { x: number; y: number };
  deltaXMm?: number;
  measuredPxPerMmX?: number;
  initialCenterErrorPx?: number;
  finalCenterErrorPx?: number;
  boxes?: OcrBoxItem[];
}

function getScreenHorizontalCenter(
  boxes: readonly OcrBoxItem[],
  anchorText?: string
): { centerX: number; anchorLabel: string } | null {
  if (boxes.length === 0) return null;
  if (anchorText) {
    const m = matchTargetTextBox(boxes, [anchorText]);
    if (m) return { centerX: m.box.center.x, anchorLabel: m.box.text };
  }
  const minX = Math.min(...boxes.map((b) => b.x));
  const maxX = Math.max(...boxes.map((b) => b.x + b.w));
  return { centerX: (minX + maxX) / 2, anchorLabel: 'all-boxes-bbox' };
}

export async function executeAutoAlignView(
  input: AutoAlignViewInput,
  httpRequest: (url: string) => Promise<string>
): Promise<{ output: AutoAlignViewOutput; frame: string | null }> {
  const state = getArmState();
  const initialPosition = { x: state.currentX, y: state.currentY };

  if (!state.isConnected || state.resourceHandle <= 0) {
    return {
      output: {
        success: false,
        message: 'Not connected to arm controller. Call arm-connect first.',
        initialPosition,
        alignedPosition: initialPosition,
      },
      frame: null,
    };
  }

  const send = async (daima: string) => {
    await httpRequest(buildArmApiUrl({ duankou: '0', hco: state.resourceHandle, daima }));
  };

  try {
    // Ensure stylus is raised (Z=0) before any probing move.
    await send('Z0');

    const scan1 = await runScreenScan({
      deviceTestSetId: input.deviceTestSetId,
      waitStable: true,
      minDelayMs: 150,
      maxWaitMs: 1500,
    });
    if (!scan1 || !scan1.success || scan1.boxes.length === 0) {
      return {
        output: {
          success: false,
          message: 'No text detected in current camera view; move arm roughly near the lit device screen first.',
          initialPosition,
          alignedPosition: initialPosition,
        },
        frame: null,
      };
    }

    const targetCenterX = scan1.frameWidth / 2;
    const c1 = getScreenHorizontalCenter(scan1.boxes, input.anchorText);
    if (!c1) {
      return {
        output: {
          success: false,
          message: 'Could not determine horizontal center from OCR boxes.',
          initialPosition,
          alignedPosition: initialPosition,
        },
        frame: null,
      };
    }

    const initialErrPx = Math.round(c1.centerX - targetCenterX);
    // Already well-centered within ±20px -> no movement needed.
    if (Math.abs(initialErrPx) <= 20) {
      const frame = input.returnFrame ? await captureFrame() : null;
      return {
        output: {
          success: true,
          message: `Screen already centered within ${initialErrPx}px at (${initialPosition.x}, ${initialPosition.y}).`,
          initialPosition,
          alignedPosition: initialPosition,
          deltaXMm: 0,
          initialCenterErrorPx: initialErrPx,
          finalCenterErrorPx: initialErrPx,
          boxes: scan1.boxes,
        },
        frame,
      };
    }

    // Choose probe direction so screen moves TOWARD the center, never out of frame.
    // On this gantry, moving +X shifts the device left in the image (negative pixel delta).
    const probeSign = initialErrPx > 0 ? 1 : -1;
    const probeX = Math.max(0, Math.min(300, initialPosition.x + probeSign * input.probeStepMm));
    if (probeX === initialPosition.x) {
      return {
        output: {
          success: false,
          message: 'Cannot probe further: arm is already at axis boundary.',
          initialPosition,
          alignedPosition: initialPosition,
        },
        frame: null,
      };
    }

    await send(`X${probeX}Y${initialPosition.y}`);
    updateArmState({ currentX: probeX, currentY: initialPosition.y });
    await waitForScreenStable({ minDelayMs: 350, maxWaitMs: 1800 });

    const scan2 = await runScreenScan({
      deviceTestSetId: input.deviceTestSetId,
      waitStable: false,
    });
    if (!scan2 || !scan2.success || scan2.boxes.length === 0) {
      // Restore initial position if probe lost sight of text.
      await send(`X${initialPosition.x}Y${initialPosition.y}`);
      updateArmState({ currentX: initialPosition.x, currentY: initialPosition.y });
      return {
        output: {
          success: false,
          message: 'Lost text during probe step; restored initial arm position.',
          initialPosition,
          alignedPosition: initialPosition,
        },
        frame: null,
      };
    }

    // Match a shared OCR box between scan1 and scan2 to measure exact du/dX slope.
    let duSum = 0;
    let matchCount = 0;
    for (const b1 of scan1.boxes) {
      const matched = matchTargetTextBox(scan2.boxes, [b1.text]);
      if (matched && matched.matchType === 'exact') {
        duSum += matched.box.center.x - b1.center.x;
        matchCount += 1;
      }
    }
    const c2 = getScreenHorizontalCenter(scan2.boxes, input.anchorText);
    const dxProbe = probeX - initialPosition.x;
    const duAvg = matchCount > 0 ? duSum / matchCount : ((c2?.centerX ?? c1.centerX) - c1.centerX);
    const duPerMm = duAvg / dxProbe;

    if (!Number.isFinite(duPerMm) || Math.abs(duPerMm) < 1.5) {
      await send(`X${initialPosition.x}Y${initialPosition.y}`);
      updateArmState({ currentX: initialPosition.x, currentY: initialPosition.y });
      return {
        output: {
          success: false,
          message: `Unreliable optical displacement measured (${duPerMm.toFixed(2)} px/mm); restored initial position.`,
          initialPosition,
          alignedPosition: initialPosition,
        },
        frame: null,
      };
    }

    // Compute remaining adjustment from probeX to put screen center at frameWidth / 2.
    const errAfterProbe = (c2?.centerX ?? c1.centerX) - targetCenterX;
    const rawDeltaFromProbe = -errAfterProbe / duPerMm;
    const totalDelta = (probeX - initialPosition.x) + rawDeltaFromProbe;
    const clampedTotalDelta = Math.max(-input.maxAdjustMm, Math.min(input.maxAdjustMm, totalDelta));
    const alignedX = Math.max(0, Math.min(300, Math.round(initialPosition.x + clampedTotalDelta)));

    if (alignedX !== probeX) {
      await send(`X${alignedX}Y${initialPosition.y}`);
      updateArmState({ currentX: alignedX, currentY: initialPosition.y });
      await waitForScreenStable({ minDelayMs: 350, maxWaitMs: 1800 });
    }

    const finalScan = await runScreenScan({
      deviceTestSetId: input.deviceTestSetId,
      waitStable: false,
    });
    const finalCenter = finalScan?.success
      ? getScreenHorizontalCenter(finalScan.boxes, input.anchorText)
      : null;
    const finalErrPx = finalCenter ? Math.round(finalCenter.centerX - targetCenterX) : undefined;
    const frame = input.returnFrame ? await captureFrame() : null;

    return {
      output: {
        success: true,
        message: `Auto-aligned X: ${initialPosition.x} -> ${alignedX}mm (scale=${Math.abs(duPerMm).toFixed(1)} px/mm, center error ${initialErrPx}px -> ${finalErrPx ?? '?'}px)`,
        initialPosition,
        alignedPosition: { x: alignedX, y: initialPosition.y },
        deltaXMm: alignedX - initialPosition.x,
        measuredPxPerMmX: Math.round(Math.abs(duPerMm) * 100) / 100,
        initialCenterErrorPx: initialErrPx,
        finalCenterErrorPx: finalErrPx,
        boxes: finalScan?.boxes ?? scan2.boxes,
      },
      frame,
    };
  } catch (error) {
    const latest = getArmState();
    return {
      output: {
        success: false,
        message: `auto-align-view failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        initialPosition,
        alignedPosition: { x: latest.currentX, y: latest.currentY },
      },
      frame: null,
    };
  }
}
