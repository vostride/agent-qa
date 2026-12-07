export function hideWebdriverFlag() {
  Object.defineProperty(navigator, 'webdriver', { get: () => false })
}

export function readPlatform() {
  return navigator.platform
}
