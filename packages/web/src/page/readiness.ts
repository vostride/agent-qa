export function checkLoadingIndicators(selectors: string[]): boolean {
  return selectors.some((sel) => document.querySelector(sel) !== null)
}

export function checkLoadingGone(selectors: string[]): boolean {
  return !selectors.some((sel) => document.querySelector(sel))
}

export function checkAnimationsRunning(): boolean {
  return document.getAnimations().filter((a) => a.playState === 'running').length > 0
}

export function checkAnimationsSettled(): boolean {
  return document.getAnimations().filter((a) => a.playState === 'running').length === 0
}
