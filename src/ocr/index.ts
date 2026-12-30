export type { ROI, OcrSceneConfig } from './types';
export { rotateVideoFrameToCanvas, cropToROI, scaleCanvas } from './geometry';
export { MNEMONIC_SCENE, VERIFY_NUMBER_SCENE, VERIFY_OPTIONS_SCENE } from './scenes';
export {
  captureGrayscaleSample,
  computeFrameDiff,
  waitForFrameStability,
  waitForVisualChange,
  type FrameStabilityOptions,
  type FrameStabilityResult,
} from './frameStability';
export {
  CALIBRATION_REFERENCE_FRAME,
  toReferencePixel,
  fromReferencePixel,
  applyHomographyMatrix,
  fitHomographyCalibration,
  mapFramePixelToArm,
  mapArmToFramePixel,
  loadHomographyCalibration,
  saveHomographyCalibration,
  clearHomographyCalibration,
  type Point2D,
  type CalibrationPointPair,
  type HomographyCalibration,
} from './homography';
export {
  enrichOcrBoxes,
  matchTargetTextBox,
  findBackAction,
  classifyScreen,
  locateVerifyOptionsBySlotY,
  type OcrBoxItem,
  type ScreenPageKind,
  type RecoveryAction,
  type ScreenAnalysis,
  type SlottedVerifyOption,
} from './pageNavigator';
