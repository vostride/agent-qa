export type ImageFact = 'document' | 'scroll' | 'viewport'

// Facts that changed between the tree and the image, and those missing from either read.
export interface ImageComparison {
  differs: ImageFact[]
  notCompared: ImageFact[]
}
