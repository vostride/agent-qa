import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

test('WebdriverIO’s HTML parser can select and remove excluded elements', () => {
  const fromAdapter = createRequire(new URL('../../packages/ios/package.json', import.meta.url))
  const fromDriver = createRequire(fromAdapter.resolve('webdriverio'))
  const { load } = fromDriver('cheerio')
  const $ = load('<main><button>Save &amp; exit</button><span hidden>Pending</span></main>')

  $('main > [hidden]').remove()
  assert.equal($('main > button:first-child').text(), 'Save & exit')
  assert.equal($('main').html(), '<button>Save &amp; exit</button>')
})
