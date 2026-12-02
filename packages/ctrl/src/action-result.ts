import type { RecordingAnnotationWitness } from '@vostride/agent-qa-schema'

export interface ActionResult {
  recordingAnnotation?: RecordingAnnotationWitness
  success: boolean
  error?: string
  screenshot?: Buffer
  metadata?: Record<string, unknown>
  coordinates?: { x: number; y: number }
  boundingBox?: { x: number; y: number; width: number; height: number }
  startCoordinates?: { x: number; y: number }
  endCoordinates?: { x: number; y: number }
  data?: unknown
}
