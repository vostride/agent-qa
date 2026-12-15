import type { ImageComparison } from '../screen/image-comparison'

export interface ObservationEvidence {
  id: string
  mismatch?: ImageComparison
}
