export function fontsLoading() {
  return document.fonts.status === 'loading'
}

// Give a script started on load a chance to run. A clock or spinner need not stop.
export function paints() {
  return new Promise<boolean>(resolve => {
    let quiet = 0
    let frames = 0
    const changes = new MutationObserver(() => { quiet = 0 })
    changes.observe(document, { subtree: true, characterData: true, childList: true, attributes: true })
    function painted() {
      if (++quiet >= 4 || ++frames >= 12) {
        changes.disconnect()
        resolve(true)
      } else requestAnimationFrame(painted)
    }
    requestAnimationFrame(painted)
  })
}
