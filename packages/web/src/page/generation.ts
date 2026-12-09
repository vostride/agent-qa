// The generation of the document this runs in: its `performance.timeOrigin`, read through the
// prototype's getter so a page that shadows the property reads its own document's value. Through
// a locator it runs in the frame of the element the locator resolves.
export function readGeneration(): number | null {
  const getter = Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')?.get
  return getter ? getter.call(performance) : null
}
