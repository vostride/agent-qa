import { expect, test } from 'vitest'
import { plain, redact } from './plain.ts'

test('colours, titles and other control characters are gone', () => {
  expect(plain('\u001B[31mNo\u001B[0m file\u0007 \u001B]0;title\u0007for\r the\tnotes\u009B2J\n')).toBe('No file for the\tnotes\n')
})

test('secrets stay out, and everything else can still be read', () => {
  const environment = { SESSION_SECRET: 'oak-and-pine', API_KEY: 'on', NOTES_DAY: '2026-02-30', CERT_KEY: '-----BEGIN-----\nabcdefgh' }
  expect(redact('oak-and-pine is on, abcdefgh too', environment)).toBe('[SESSION_SECRET] is on, [CERT_KEY] too')
  expect(redact('2026-02-30 is no day', environment)).toBe('2026-02-30 is no day')
  expect(redact('cannot open postgres://ada:hunter2@db/notes', {})).toBe('cannot open postgres://ada:[password]@db/notes')
})
