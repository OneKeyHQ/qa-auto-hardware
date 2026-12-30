/**
 * MCP Tool: ocr-scan
 * Runs a real-time (~100ms) full-screen OCR scan returning detected text boxes,
 * pixel centers, calibrated physical arm coordinates (if calibrated), current
 * arm position, page classification, and suggested back/recovery action.
 */

import { z } from 'zod';
import {
  getArmState,
  runScreenScan,
  captureFrame,
} from '../state';
import type { OcrBoxItem, ScreenAnalysis } from '../../../src/ocr/pageNavigator';
import type { FrameStabilityResult } from '../../../src/ocr/frameStability';

export const ocrScanSchema = z.object({
  deviceTestSetId: z
    .enum(['pro', 'pro2', 'neo'])
    .optional()
    .default('neo')
    .describe('Device type for screen state classification and recovery hints (default: neo)'),
  waitStable: z
    .boolean()
    .optional()
    .default(false)
    .describe('Whether to wait for camera frame stability before scanning (default: false)'),
  minDelayMs: z
    .number()
    .int()
    .min(0)
    .max(5000)
    .optional()
    .describe('Minimum settle delay in ms when waitStable is true'),
  maxWaitMs: z
    .number()
    .int()
    .min(200)
    .max(10000)
    .optional()
    .describe('Maximum stability wait time in ms when waitStable is true'),
  returnFrame: z
    .boolean()
    .optional()
    .default(false)
    .describe('Whether to also return the JPEG frame (default: false for lowest latency)'),
});

export type OcrScanInput = z.infer<typeof ocrScanSchema>;

export interface OcrScanOutput {
  success: boolean;
  message: string;
  armPosition: { x: number; y: number };
  armConnected: boolean;
  elapsedMs?: number;
  frameSize?: { width: number; height: number };
  calibrated?: boolean;
  calibrationRmsMm?: number;
  text?: string;
  confidence?: number;
  boxes?: OcrBoxItem[];
  analysis?: ScreenAnalysis;
  stability?: FrameStabilityResult;
}

export async function executeOcrScan(
  input: OcrScanInput
): Promise<{ output: OcrScanOutput; frame: string | null }> {
  const arm = getArmState();
  const scan = await runScreenScan({
    deviceTestSetId: input.deviceTestSetId,
    waitStable: input.waitStable,
    minDelayMs: input.minDelayMs,
    maxWaitMs: input.maxWaitMs,
  });

  if (!scan || !scan.success) {
    return {
      output: {
        success: false,
        message: scan?.reason || 'Screen scan failed or renderer not ready',
        armPosition: { x: arm.currentX, y: arm.currentY },
        armConnected: arm.isConnected,
      },
      frame: null,
    };
  }

  const frame = input.returnFrame ? await captureFrame() : null;
  return {
    output: {
      success: true,
      message: `Scanned ${scan.boxes.length} text box(es) in ${scan.elapsedMs}ms [${scan.analysis.pageKind}: ${scan.analysis.summary}]`,
      armPosition: { x: arm.currentX, y: arm.currentY },
      armConnected: arm.isConnected,
      elapsedMs: scan.elapsedMs,
      frameSize: { width: scan.frameWidth, height: scan.frameHeight },
      calibrated: scan.calibrated,
      calibrationRmsMm: scan.calibrationRmsMm,
      text: scan.text,
      confidence: scan.confidence,
      boxes: scan.boxes,
      analysis: scan.analysis,
      stability: scan.stability,
    },
    frame,
  };
}
