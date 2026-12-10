import type { CtrlInputTransform } from '@vostride/agent-qa-ctrl'
import type { ScreenState } from '@vostride/agent-qa-schema'

// Read off the capture stamp: the planner may have seen a resized copy of the screen.
export function inputTransformOf(state: ScreenState): CtrlInputTransform {
  const { metadata } = state
  const scaled = metadata.captureMode === 'full'
    && metadata.imageWidth > 0
    && metadata.imageHeight > 0
    && metadata.viewportWidth > 0
    && metadata.viewportHeight > 0
  return {
    coordSpace: metadata.coordSpace,
    scaleX: scaled ? metadata.viewportWidth / metadata.imageWidth : 1,
    scaleY: scaled ? metadata.viewportHeight / metadata.imageHeight : 1,
    offsetX: 0,
    offsetY: 0,
  }
}
