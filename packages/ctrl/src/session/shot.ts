import type {
  BoundingBox,
  ImageComparison,
  ObservedNode,
  Point,
  Viewport,
} from '@vostride/agent-qa-schema'

import { withAbort } from '../abort.js'
import type { PlatformAdapter, ShotCapture, ShotCaptureRequest } from '../adapter/platform.js'
import { imageSizeOf, wholePixelBound } from '../image-size.js'
import { hasArea } from '../reads/in-view.js'
import { redactSecretValue, type SecretRedactorPort } from '../secrets.js'
import type { CtrlInputTransform, CtrlObservation } from './status.js'

export const DEFAULT_SHOT_MAX_SIDE = 8_000

export interface CtrlShotRequest {
  observationId: string
  target: 'viewport' | 'full-page' | { ref: string }
  maxSide?: number
  signal?: AbortSignal
  secretRedactor?: SecretRedactorPort
}

interface ShotTransform extends CtrlInputTransform {
  scroll?: Point
  frameOffsets?: readonly Point[]
}

interface CapturedImage {
  image: Buffer
  capturedAt: number
  covers?: BoundingBox
  whole?: Viewport
  transform?: ShotTransform
  pageSaw: 'nothing' | 'resize-event' | 'not-reported'
  imageComparison?: ImageComparison
}

type ImageRead = CapturedImage & { size: Viewport | undefined }

export type CtrlShotResult =
  | (CapturedImage & {
      kind: 'taken'
      observationId: string
      latest: boolean
      target: CtrlShotRequest['target']
      partial: boolean
      covers: BoundingBox
      whole: Viewport
      transform: ShotTransform
    })
  | {
      kind: 'refused'
      reason:
        | 'observation-not-retained'
        | 'unsupported'
        | 'ref-not-found'
        | 'box-unknown'
        | 'bound-invalid'
      sentence: string
    }
  | { kind: 'not-taken'; reason: 'capture-failed' | 'cancelled' | 'size-unknown' | 'place-unknown' }
  | { kind: 'not-taken'; reason: 'bound-unsupported'; size: Viewport; maxSide: number }

type Tree = Pick<CtrlObservation, 'state' | 'frames' | 'measured'>

function compareImage(
  { frames, measured }: Tree,
  after: NonNullable<ShotCapture['after']>,
): ImageComparison {
  const { scrollX, scrollY, viewportWidth, viewportHeight } = measured ?? {}
  const generation = frames?.[0]?.generation
  const comparison: ImageComparison = { differs: [], notCompared: [] }
  if (generation === undefined || after.generation === undefined) {
    comparison.notCompared.push('document')
  } else if (generation !== after.generation) {
    comparison.differs.push('document')
  }
  if (
    scrollX === undefined ||
    scrollY === undefined ||
    after.scrollX === undefined ||
    after.scrollY === undefined
  ) {
    comparison.notCompared.push('scroll')
  } else if (scrollX !== after.scrollX || scrollY !== after.scrollY) {
    comparison.differs.push('scroll')
  }
  if (
    viewportWidth === undefined ||
    viewportHeight === undefined ||
    after.viewportWidth === undefined ||
    after.viewportHeight === undefined
  ) {
    comparison.notCompared.push('viewport')
  } else if (viewportWidth !== after.viewportWidth || viewportHeight !== after.viewportHeight) {
    comparison.differs.push('viewport')
  }
  return comparison
}

function placementOf(
  request: ShotCaptureRequest,
  { covers, after }: ShotCapture,
  { state }: Tree,
): Pick<CapturedImage, 'covers' | 'transform'> {
  const { coordSpace } = state.metadata
  const unit = { coordSpace, scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 }
  const { scrollX, scrollY } = after ?? {}
  const scroll =
    scrollX === undefined || scrollY === undefined ? undefined : { x: scrollX, y: scrollY }
  if (request.target === 'viewport') {
    return { transform: unit, ...(scroll && covers ? { covers } : {}) }
  }
  if (!covers) return {}
  if (!scroll) return { covers }
  return {
    covers,
    transform: {
      ...unit,
      offsetX: covers.x - scroll.x,
      offsetY: covers.y - scroll.y,
      scroll,
      ...(request.target === 'element' ? { frameOffsets: request.frameOffsets } : {}),
    },
  }
}

function readImage(image: Buffer) {
  const capturedAt = Date.now()
  const size = imageSizeOf(image)
  return { image, capturedAt, size: size.width > 0 && size.height > 0 ? size : undefined }
}

// An observe keeps the image even when its size or place is unknown.
export async function captureImage(
  adapter: PlatformAdapter,
  request: ShotCaptureRequest,
  tree: Tree,
  signal?: AbortSignal,
): Promise<ImageRead | undefined> {
  if (signal?.aborted) return undefined
  if (adapter.captureShot) {
    let capture: ShotCapture | undefined
    try {
      capture = await withAbort(adapter.captureShot(request), signal)
    } catch {
      return undefined
    }
    if (!capture) return undefined
    const { image, whole, resizeEventSent, after } = capture
    return {
      ...readImage(image),
      ...(whole ? { whole } : {}),
      ...placementOf(request, capture, tree),
      pageSaw:
        resizeEventSent === undefined
          ? 'not-reported'
          : resizeEventSent
            ? 'resize-event'
            : 'nothing',
      ...(after ? { imageComparison: compareImage(tree, after) } : {}),
    }
  }

  if (request.target !== 'viewport' || !adapter.screenshot) return undefined
  let image: Buffer | undefined
  try {
    image = await withAbort(adapter.screenshot(), signal)
  } catch {
    return undefined
  }
  if (!image) return undefined
  const { coordSpace, scroll, viewportWidth, viewportHeight } = tree.state.metadata
  const whole = { width: viewportWidth, height: viewportHeight }
  const captured: ImageRead = {
    ...readImage(image),
    covers: { x: scroll.offsetX, y: scroll.offsetY, ...whole },
    whole,
    pageSaw: 'not-reported',
  }
  const { size } = captured
  if (size) {
    captured.transform = {
      coordSpace,
      scaleX: viewportWidth / size.width,
      scaleY: viewportHeight / size.height,
      offsetX: 0,
      offsetY: 0,
    }
  }
  return captured
}

// Check insets on the way back up, so an unread sibling cannot prevent a clip.
function frameOffsetsFor(
  nodes: readonly (ObservedNode | string)[],
  index: number,
): Point[] | undefined {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (node.elementIndex === index) return []
    if (!node.children) continue
    const inner = frameOffsetsFor(node.children, index)
    if (!inner) continue
    if (node.role !== 'iframe') return inner
    const { box, read } = node
    if (!box || !read?.inset) return undefined
    return [{ x: box.x + read.inset.x, y: box.y + read.inset.y }, ...inner]
  }
}

function prepareShot(
  adapter: PlatformAdapter,
  { id, state, fullTree, viewport, measured }: CtrlObservation,
  { target, maxSide: requested = DEFAULT_SHOT_MAX_SIDE, secretRedactor }: CtrlShotRequest,
): ShotCaptureRequest | Extract<CtrlShotResult, { kind: 'refused' }> {
  const maxSide = wholePixelBound(requested)
  if (maxSide === undefined) {
    return {
      kind: 'refused',
      reason: 'bound-invalid',
      sentence: "A screenshot's bound holds at least one whole pixel. Nothing was captured.",
    }
  }
  if (target === 'viewport') return { target, maxSide }
  if (!adapter.captureShot) {
    return {
      kind: 'refused',
      reason: 'unsupported',
      sentence: 'This adapter takes viewport screenshots only. Nothing was captured.',
    }
  }
  if (target === 'full-page') return { target, maxSide }
  const index = state.elements.findIndex((element) => element.ref === target.ref)
  if (index === -1) {
    const ref = redactSecretValue(target.ref, secretRedactor)
    const source = redactSecretValue(id, secretRedactor)
    return {
      kind: 'refused',
      reason: 'ref-not-found',
      sentence: `Ref ${ref} is not in observation ${source}. Nothing was read.`,
    }
  }
  const box = state.elements[index].bounds
  const frameOffsets = fullTree ? frameOffsetsFor(fullTree, index) : []
  const { offsetX, offsetY } = state.metadata.scroll
  const { scrollX, scrollY } = measured ?? { scrollX: offsetX, scrollY: offsetY }
  if (!hasArea(box) || !frameOffsets || scrollX === undefined || scrollY === undefined) {
    const ref = redactSecretValue(target.ref, secretRedactor)
    const source = redactSecretValue(id, secretRedactor)
    return {
      kind: 'refused',
      reason: 'box-unknown',
      sentence:
        `Ref ${ref} has no box that can be clipped in observation ${source}. ` +
        'Nothing was captured.',
    }
  }
  return {
    target: 'element',
    maxSide,
    box,
    frameOffsets,
    scroll: { x: scrollX, y: scrollY },
    viewport,
  }
}

export async function takeShot(
  adapter: PlatformAdapter,
  observation: CtrlObservation,
  request: CtrlShotRequest,
  latest: boolean,
): Promise<CtrlShotResult> {
  const prepared = prepareShot(adapter, observation, request)
  if ('kind' in prepared) return prepared
  const captured = await captureImage(adapter, prepared, observation, request.signal)
  if (!captured) {
    return { kind: 'not-taken', reason: request.signal?.aborted ? 'cancelled' : 'capture-failed' }
  }
  const { size, transform, covers, whole, ...details } = captured
  // Even a clipped image must fit the bound according to its own header.
  if (!size) return { kind: 'not-taken', reason: 'size-unknown' }
  const { maxSide } = prepared
  if (size.width > maxSide || size.height > maxSide) {
    return { kind: 'not-taken', reason: 'bound-unsupported', size, maxSide }
  }
  if (!covers || !whole || !transform) return { kind: 'not-taken', reason: 'place-unknown' }
  return {
    kind: 'taken',
    observationId: observation.id,
    latest,
    target: request.target,
    ...details,
    covers,
    whole,
    transform,
    partial: covers.width < whole.width || covers.height < whole.height,
  }
}
