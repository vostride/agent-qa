import type { Ref } from '../primitives/ref'

export interface RefTargeted {
  ref: Ref
}

// The adapters read it and there is no default. A tap takes the toggle words only.
export type ToggleDesiredState = 'checked' | 'unchecked' | 'selected' | 'unselected'
export type DesiredState = ToggleDesiredState | 'expanded' | 'collapsed' | 'pressed' | 'unpressed'

export interface NoPlatform {
  readonly platform?: never
}

export type RequireAtLeastOne<T> = {
  [K in keyof T]-?: Required<Pick<T, K>> & Partial<Omit<T, K>>
}[keyof T]

export type TabSelector = RequireAtLeastOne<{
  index: number
  title: string
  url: string
}>
