// The signatures name no DOM type: the Node side reads these declarations without the DOM lib.

export function currentDocument(): unknown {
  return document
}

export function isCurrentDocument(held: unknown): boolean {
  return held === document
}
