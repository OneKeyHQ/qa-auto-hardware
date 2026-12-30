/**
 * MCP Tool: click-text
 * Locates target UI text via real-time OCR, maps its center pixel to physical
 * arm coordinates (using saved Homography calibration or fallback coordinates),
 * clicks it, verifies screen transition, retries on missed tap, and optionally
 * auto-navigates back if a wrong page was entered.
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
import {
  matchTargetTextBox,
  type OcrBoxItem,
  type RecoveryAction,
  type ScreenAnalysis,
} from '../../../src/ocr/pageNavigator';

export const clickTextSchema = z.object({
  targets: z
    .array(z.string().min(1))
    .min(1)
    .describe('Target button/item texts to find and click via OCR (e.g. ["简体中文", "继续"])'),
  deviceTestSetId: z
    .enum(['pro', 'pro2', 'neo'])
    .optional()
    .default('neo')
    .describe('Device type (default: neo)'),
  fallbackCoord: z
    .object({ x: z.number().min(0), y: z.number().min(0) })
    .optional()
    .describe('Optional fallback physical arm coordinate (mm) if calibration has not been saved yet'),
  viewPosition: z
    .object({ x: z.number().min(0), y: z.number().min(0) })
    .optional()
    .describe('Viewing position to move to before scanning and after clicking (defaults to current arm position)'),
  expectedAfterText: z
    .array(z.string().min(1))
    .optional()
    .describe('Optional text keywords expected to appear AFTER clicking; used to detect wrong-page taps'),
  autoBackOnWrongPage: z
    .boolean()
    .optional()
    .default(true)
    .describe('When expectedAfterText is provided and the tap lands on a different unexpected page, automatically tap back (default: true)'),
  maxTapRetries: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .default(1)
    .describe('Retries if the screen does not change at all after tapping (default: 1)'),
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
    .describe('Whether to capture and return a frame after completion (default: true)'),
});

export type ClickTextInput = z.infer<typeof clickTextSchema>;

export interface ClickTextOutput {
  success: boolean;
  message: string;
  matchedBox?: OcrBoxItem;
  clickedCoord?: { x: number; y: number };
  usedCalibration?: boolean;
  tapAttempts: number;
  screenChanged?: boolean;
  expectedMatched?: boolean;
  recoveredByBack?: boolean;
  recoveryAction?: RecoveryAction;
  afterPage?: ScreenAnalysis;
  armPosition: { x: number; y: number };
}

export async function executeClickText(
  input: ClickTextInput,
  httpRequest: (url: string) => Promise<string>
): Promise<{ output: ClickTextOutput; frame: string | null }> {
  const state = getArmState();
  if (!state.isConnected || state.resourceHandle <= 0) {
    return {
      output: {
        success: false,
        message: 'Not connected to arm controller. Call arm-connect first.',
        tapAttempts: 0,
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
  if (state.currentX !== viewPos.x || state.currentY !== viewPos.y) {
    await send(`X${viewPos.x}Y${viewPos.y}`);
    updateArmState({ currentX: viewPos.x, currentY: viewPos.y });
  }

  const beforeScan = await runScreenScan({
    deviceTestSetId: input.deviceTestSetId,
    waitStable: true,
    minDelayMs: 250,
    maxWaitMs: 2200,
  });

  if (!beforeScan || !beforeScan.success) {
    return {
      output: {
        success: false,
        message: beforeScan?.reason || 'Failed to run OCR screen scan before click-text',
        tapAttempts: 0,
        armPosition: { x: viewPos.x, y: viewPos.y },
      },
      frame: null,
    };
  }

  const matched = matchTargetTextBox(beforeScan.boxes, input.targets);
  if (!matched) {
    const frame = input.returnFrame ? await captureFrame() : null;
    return {
      output: {
        success: false,
        message: `Target text [${input.targets.join(', ')}] not found on screen (${beforeScan.analysis.pageKind}: ${beforeScan.boxes.map((b) => b.text).join(', ') || '(empty)'})`,
        tapAttempts: 0,
        afterPage: beforeScan.analysis,
        armPosition: { x: viewPos.x, y: viewPos.y },
      },
      frame,
    };
  }

  const targetCoord = matched.box.armCoord ?? input.fallbackCoord;
  const usedCalibration = Boolean(matched.box.armCoord);
  if (!targetCoord) {
    const frame = input.returnFrame ? await captureFrame() : null;
    return {
      output: {
        success: false,
        message: `Found "${matched.box.text}" at pixel (${matched.box.center.x}, ${matched.box.center.y}), but no Homography calibration is saved and no fallbackCoord was provided. Complete 4-point calibration in CameraPanel first.`,
        matchedBox: matched.box,
        usedCalibration: false,
        tapAttempts: 0,
        afterPage: beforeScan.analysis,
        armPosition: { x: viewPos.x, y: viewPos.y },
      },
      frame,
    };
  }

  let tapAttempts = 0;
  let afterScan = beforeScan;
  let screenChanged = false;

  try {
    for (let attempt = 0; attempt <= input.maxTapRetries; attempt++) {
      tapAttempts += 1;
      const effectiveDepth = Math.min(14, input.depth + (attempt > 0 ? 1 : 0));
      await executeClickStep(
        { label: `clickText:${matched.box.text}`, x: targetCoord.x, y: targetCoord.y, depth: effectiveDepth },
        send,
        delay,
        { clickDelay: ARM_CONFIG.clickDelay, zUp: ARM_CONFIG.zUp }
      );
      updateArmState({ currentX: targetCoord.x, currentY: targetCoord.y });

      // Move back to viewing position to verify screen reaction without arm blocking the camera.
      await send(`X${viewPos.x}Y${viewPos.y}`);
      updateArmState({ currentX: viewPos.x, currentY: viewPos.y });
      await waitForScreenStable({ minDelayMs: 450, maxWaitMs: 2400 });

      const nextScan = await runScreenScan({
        deviceTestSetId: input.deviceTestSetId,
        waitStable: false,
      });
      if (nextScan && nextScan.success) {
        afterScan = nextScan;
        // Compare non-status-bar content (exclude top 36% where battery / "Neo D0B2"<->"Neo DOB2" can flicker).
        const bodySignature = (scan: typeof beforeScan) =>
          scan.boxes
            .filter((b) => scan.frameHeight <= 0 || b.center.y >= scan.frameHeight * 0.35)
            .map((b) => b.text.trim())
            .filter(Boolean)
            .join('\n');
        const textChanged = bodySignature(afterScan) !== bodySignature(beforeScan);
        const targetGone = !matchTargetTextBox(afterScan.boxes, [matched.box.text]);
        screenChanged = textChanged || targetGone;
        if (screenChanged) break;
      }
    }

    let expectedMatched: boolean | undefined;
    let recoveredByBack = false;
    let recoveryAction: RecoveryAction | undefined;

    if (input.expectedAfterText && input.expectedAfterText.length > 0) {
      expectedMatched = Boolean(matchTargetTextBox(afterScan.boxes, input.expectedAfterText));
      if (!expectedMatched && screenChanged && input.autoBackOnWrongPage) {
        // Screen changed to something unexpected (likely a wrong tap) — auto navigate back.
        const back = afterScan.analysis.suggestedBackAction;
        if (back && back.armCoord) {
          recoveryAction = back;
          await executeClickStep(
            { label: back.label, x: back.armCoord.x, y: back.armCoord.y, depth: input.depth },
            send,
            delay,
            { clickDelay: ARM_CONFIG.clickDelay, zUp: ARM_CONFIG.zUp }
          );
          await send(`X${viewPos.x}Y${viewPos.y}`);
          updateArmState({ currentX: viewPos.x, currentY: viewPos.y });
          await waitForScreenStable({ minDelayMs: 450, maxWaitMs: 2400 });
          const recoveredScan = await runScreenScan({
            deviceTestSetId: input.deviceTestSetId,
            waitStable: false,
          });
          if (recoveredScan && recoveredScan.success) {
            afterScan = recoveredScan;
          }
          recoveredByBack = true;
        }
      }
    }

    const ok = expectedMatched !== undefined ? expectedMatched : screenChanged;
    const frame = input.returnFrame ? await captureFrame() : null;
    const latest = getArmState();
    return {
      output: {
        success: ok,
        message: ok
          ? `Clicked "${matched.box.text}" at (${targetCoord.x}, ${targetCoord.y})${usedCalibration ? ' [calibrated]' : ' [fallback]'} in ${tapAttempts} attempt(s) -> ${afterScan.analysis.pageKind}`
          : recoveredByBack
            ? `Tap on "${matched.box.text}" entered unexpected page (expected [${input.expectedAfterText?.join(', ')}]); automatically navigated back via ${recoveryAction?.label ?? 'back'} -> now on ${afterScan.analysis.pageKind}`
            : `Clicked "${matched.box.text}" at (${targetCoord.x}, ${targetCoord.y}) (${tapAttempts} attempt(s)), but expected transition was not confirmed (page: ${afterScan.analysis.pageKind})`,
        matchedBox: matched.box,
        clickedCoord: targetCoord,
        usedCalibration,
        tapAttempts,
        screenChanged,
        expectedMatched,
        recoveredByBack,
        recoveryAction,
        afterPage: afterScan.analysis,
        armPosition: { x: latest.currentX, y: latest.currentY },
      },
      frame,
    };
  } catch (error) {
    // Safety recovery: never leave stylus lowered or arm blocking the camera after a transient error.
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
        message: `click-text failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        matchedBox: matched.box,
        clickedCoord: targetCoord,
        usedCalibration,
        tapAttempts,
        armPosition: { x: latest.currentX, y: latest.currentY },
      },
      frame: null,
    };
  }
}
