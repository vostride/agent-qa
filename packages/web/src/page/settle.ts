export function settleFrames() {
  return new Promise<'raf' | 'timeout'>((resolve) => {
    const t = setTimeout(() => resolve('timeout'), 500)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(t)
        resolve('raf')
      }),
    )
  })
}
