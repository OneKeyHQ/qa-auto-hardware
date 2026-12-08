/**
 * MCP Tool: wait-for-text
 * Polls real-time full-screen OCR until one of the target texts appears on screen
 * or timeout expires. Replaces blind sleep() delays with visual state readiness.
 */

import { z } from 'zod';
import {
  getArmState,
  runScreenScan,
  captureFrame,
  delay,
} from '../state';
import { matchTargetTextBox, type OcrBoxItem, type ScreenAnalysis } from '../../../src/ocr/pageNavigator';

export const waitForTextSchema = z.object({
  targets: z
    .array(z.string().min(1))
    .min(1)
    .describe('One or more text keywords to wait for (matches if any appears on screen)'),
  timeoutMs: z
    .number()
    .int()
    .min(500)
    .max(60000)
    .optional()
    .default(10000)
    .describe('Maximum time to wait in ms (default: 10000)'),
  pollIntervalMs: z
    .number()
    .int()
    .min(100)
    .max(3000)
    .optional()
    .default(250)
    .describe('Interval between OCR scans in ms (default: 250)'),
  deviceTestSetId: z
    .enum(['pro', 'pro2', 'neo'])
    .optional()
    .default('neo')
    .describe('Device type for screen analysis (default: neo)'),
  returnFrame: z
    .boolean()
    .optional()
    .default(false)
    .describe('Whether to capture and return a JPEG frame when matched (default: false)'),
});

export type WaitForTextInput = z.infer<typeof waitForTextSchema>;

export interface WaitForTextOutput {
  success: boolean;
  found: boolean;
  message: string;
  elapsedMs: number;
  polls: number;
  armPosition: { x: number; y: number };
  matchedTarget?: string;
  matchedBox?: OcrBoxItem;
  analysis?: ScreenAnalysis;
  boxes?: OcrBoxItem[];
}

export async function executeWaitForText(
  input: WaitForTextInput
): Promise<{ output: WaitForTextOutput; frame: string | null }> {
  const startedAt = Date.now();
  let polls = 0;
  let lastBoxes: OcrBoxItem[] = [];
  let lastAnalysis: ScreenAnalysis | undefined;

  while (Date.now() - startedAt <= input.timeoutMs) {
    polls += 1;
    const scan = await runScreenScan({
      deviceTestSetId: input.deviceTestSetId,
      waitStable: false,
    });

    if (scan && scan.success) {
      lastBoxes = scan.boxes;
      lastAnalysis = scan.analysis;
      const matched = matchTargetTextBox(scan.boxes, input.targets);
      if (matched) {
        const arm = getArmState();
        const frame = input.returnFrame ? await captureFrame() : null;
        const elapsedMs = Date.now() - startedAt;
        return {
          output: {
            success: true,
            found: true,
            message: `Found "${matched.box.text}" (target "${matched.matchedTarget}") in ${elapsedMs}ms (${polls} scans)`,
            elapsedMs,
            polls,
            armPosition: { x: arm.currentX, y: arm.currentY },
            matchedTarget: matched.matchedTarget,
            matchedBox: matched.box,
            analysis: scan.analysis,
            boxes: scan.boxes,
          },
          frame,
        };
      }
    }

    if (Date.now() - startedAt + input.pollIntervalMs > input.timeoutMs) {
      break;
    }
    await delay(input.pollIntervalMs);
  }

  const arm = getArmState();
  const elapsedMs = Date.now() - startedAt;
  const frame = input.returnFrame ? await captureFrame() : null;
  return {
    output: {
      success: false,
      found: false,
      message: `Timed out after ${elapsedMs}ms waiting for [${input.targets.join(', ')}] (current page: ${lastAnalysis?.pageKind ?? 'unknown'})`,
      elapsedMs,
      polls,
      armPosition: { x: arm.currentX, y: arm.currentY },
      analysis: lastAnalysis,
      boxes: lastBoxes,
    },
    frame,
  };
}
