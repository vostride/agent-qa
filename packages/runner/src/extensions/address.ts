// Parse the same origin for a prompt, an approval and a request. A path never narrows an approval.
export function address(text: string) {
  const url = URL.parse(/^https?:\/\//i.test(text) ? text : 'https://' + text)
  if (!url || /[\s\\\p{Cc}]/u.test(text) ||
      !/^(?:https?:\/\/)?(?:\[[^\]]+\]|[^:/?#@]+)(?::\d+)?(?:[/?#].*)?$/i.test(text)) {
    throw new Error('Give a host such as api.example.com or an HTTP or HTTPS address without a username or password.')
  }
  const { origin } = url
  return url.protocol === 'http:'
    ? { origin, shown: origin, warning: 'HTTP sends the key without encryption.' }
    : { origin, shown: url.host }
}
