import { describe, expect, it } from 'vitest'

import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import type { ScreenState } from '@vostride/agent-qa-schema'

import { inputTransformOf } from '../input-transform.js'

const base = makeScreenState({ platform: 'android' }).metadata

const stamped = (metadata: ScreenState['metadata']): ScreenState =>
  makeScreenState({ platform: 'android', metadata })

describe('the transform the loop hands in with a coordinate action', () => {
  it("scales by the viewport's size over the attached image's on each axis", () => {
    const state = stamped({
      ...base,
      captureMode: 'full',
      imageWidth: 260,
      imageHeight: 422,
    })

    expect(inputTransformOf(state)).toStrictEqual({
      coordSpace: 'viewport',
      scaleX: 1.5,
      scaleY: 2,
      offsetX: 0,
      offsetY: 0,
    })
  })

  it('has a scale of one when no image was attached', () => {
    expect(inputTransformOf(stamped({ ...base, captureMode: 'textOnly' }))).toStrictEqual({
      coordSpace: 'viewport',
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
    })
  })

  it('has a scale of one when the attached image has no size', () => {
    const state = stamped({ ...base, captureMode: 'full', imageWidth: 0, imageHeight: 0 })

    expect(inputTransformOf(state)).toStrictEqual({
      coordSpace: 'viewport',
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
    })
  })

  it("takes the screen's coordinate space", () => {
    const state = stamped({
      ...base,
      coordSpace: 'screen',
      captureMode: 'full',
      imageWidth: 390,
      imageHeight: 844,
    })

    expect(inputTransformOf(state)).toStrictEqual({
      coordSpace: 'screen',
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
    })
  })
})
