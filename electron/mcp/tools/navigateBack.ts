/**
 * MCP Tool: navigate-back
 * Inspects the current screen with real-time OCR, locates the best back / cancel /
 * close / retry button (or falls back to the top-left back icon), clicks it,
 * and verifies that the screen transitioned.
 */

import { z } from 'zod';
import {
  ARM_CONFIG,
  buildArmApiUrl,
  captureFrame,
  delay,
  getArmState,
  runScreenScan,
  updateArmState,
  waitForScreenStable,
} from '../state';
import { executeClickStep } from '../utils/executeStep';
import type { RecoveryAction, ScreenAnalysis } from '../../../src/ocr/pageNavigator';

export const navigateBackSchema = z.object({
  deviceTestSetId: z
    .enum(['pro', 'pro2', 'neo'])
    .optional()
    .default('neo')
    .describe('Device type for fallback back coordinates (default: neo)'),
  viewPosition: z
    .object({ x: z.number().min(0), y: z.number().min(0) })
    .optional()
    .describe('Optional viewing position to return to after tapping back so camera can verify transition'),
  depth: z
    .number()
    .min(1)
    .max(15)
    .optional()
    .default(12)
    .describe('Touch Z-depth in mm (default: 12)'),
  returnFrame: z
    .boolean()
    .optional()
    .default(true)
    .describe('Whether to capture and return a frame after navigating back (default: true)'),
});

export type NavigateBackInput = z.infer<typeof navigateBackSchema>;

export interface NavigateBackOutput {
  success: boolean;
  message: string;
  action?: RecoveryAction;
  clickedCoord?: { x: number; y: number };
  beforePage?: ScreenAnalysis;
  afterPage?: ScreenAnalysis;
  screenChanged?: boolean;
  armPosition: { x: number; y: number };
}

export async function executeNavigateBack(
  input: NavigateBackInput,
  httpRequest: (url: string) => Promise<string>
): Promise<{ output: NavigateBackOutput; frame: string | null }> {
  const state = getArmState();
  if (!state.isConnected || state.resourceHandle <= 0) {
    return {
      output: {
        success: false,
        message: 'Not connected to arm controller. Call arm-connect first.',
        armPosition: { x: state.currentX, y: state.currentY },
      },
      frame: null,
    };
  }

  const send = async (daima: string) => {
    await httpRequest(buildArmApiUrl({ duankou: '0', hco: state.resourceHandle, daima }));
    const xyMatch = daima.match(/X(\d+)Y(\d+)/i);
    if (xyMatch) {
      updateArmState({
        currentX: parseInt(xyMatch[1], 10),
        currentY: parseInt(xyMatch[2], 10),
      });
    }
  };

  const viewPos = input.viewPosition ?? { x: state.currentX, y: state.currentY };

  const beforeScan = await runScreenScan({
    deviceTestSetId: input.deviceTestSetId,
    waitStable: true,
    minDelayMs: 150,
    maxWaitMs: 1500,
  });

  if (!beforeScan || !beforeScan.success) {
    return {
      output: {
        success: false,
        message: beforeScan?.reason || 'Failed to scan current screen before navigating back',
        armPosition: { x: state.currentX, y: state.currentY },
      },
      frame: null,
    };
  }

  const backAction = beforeScan.analysis.suggestedBackAction;
  if (!backAction || !backAction.armCoord) {
    return {
      output: {
        success: false,
        message: 'No back or recovery target coordinate available on current screen',
        beforePage: beforeScan.analysis,
        armPosition: { x: state.currentX, y: state.currentY },
      },
      frame: null,
    };
  }

  const clickTarget = backAction.armCoord;
  try {
    await executeClickStep(
      { label: backAction.label, x: clickTarget.x, y: clickTarget.y, depth: input.depth },
      send,
      delay,
      { clickDelay: ARM_CONFIG.clickDelay, zUp: ARM_CONFIG.zUp }
    );
    updateArmState({ currentX: clickTarget.x, currentY: clickTarget.y });

    // Move back to viewing position to observe the resulting screen cleanly.
    await send(`X${viewPos.x}Y${viewPos.y}`);
    updateArmState({ currentX: viewPos.x, currentY: viewPos.y });
    await waitForScreenStable({ minDelayMs: 400, maxWaitMs: 2200 });

    const afterScan = await runScreenScan({
      deviceTestSetId: input.deviceTestSetId,
      waitStable: false,
    });

    const screenChanged = Boolean(
      afterScan
      && afterScan.success
      && (afterScan.text.trim() !== beforeScan.text.trim()
        || afterScan.analysis.pageKind !== beforeScan.analysis.pageKind)
    );

    const frame = input.returnFrame ? await captureFrame() : null;
    const latest = getArmState();
    return {
      output: {
        success: true,
        message: `${backAction.label} at (${clickTarget.x}, ${clickTarget.y}); page ${beforeScan.analysis.pageKind} -> ${afterScan?.analysis.pageKind ?? 'unknown'}${screenChanged ? '' : ' (screen text unchanged)'}`,
        action: backAction,
        clickedCoord: clickTarget,
        beforePage: beforeScan.analysis,
        afterPage: afterScan?.analysis,
        screenChanged,
        armPosition: { x: latest.currentX, y: latest.currentY },
      },
      frame,
    };
  } catch (error) {
    try {
      await send(`Z${ARM_CONFIG.zUp}`);
      await send(`X${viewPos.x}Y${viewPos.y}`);
    } catch {
      // Ignore secondary recovery error
    }
    const latest = getArmState();
    return {
      output: {
        success: false,
        message: `navigate-back failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        action: backAction,
        clickedCoord: clickTarget,
        beforePage: beforeScan.analysis,
        armPosition: { x: latest.currentX, y: latest.currentY },
      },
      frame: null,
    };
  }
}
