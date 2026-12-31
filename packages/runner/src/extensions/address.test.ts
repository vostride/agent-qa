import { expect, test } from 'vitest'
import { address } from './address.ts'

test('the address shown for approval is the parsed host and port, without the path', () => {
  expect(address('BÜCHER.example:443')).toEqual({ origin: 'https://xn--bcher-kva.example', shown: 'xn--bcher-kva.example' })
  expect(address('https://Books.example:8443/changes?list=all')).toEqual({
    origin: 'https://books.example:8443', shown: 'books.example:8443',
  })
  expect(address('http://[::1]:8090')).toEqual({
    origin: 'http://[::1]:8090', shown: 'http://[::1]:8090', warning: expect.stringContaining('without encryption'),
  })
})

test('ambiguous addresses and other protocols are refused without quoting the input', () => {
  for (const text of [
    '', '/site', '//other.example', 'ftp://books.example', 'https:///books.example', 'https://',
    'books.example:65536', 'https://books.example@other.example', 'books.example\\@other.example',
    'https://user:private@books.example', 'books.\nexample', 'books.example /other',
  ]) {
    expect(() => address(text)).toThrow(/^Give a host .*without a username or password\.$/)
  }
})
