import { isDeepStrictEqual } from 'node:util'
import { parseData, Recording, type Asked } from '@vostride/protocol/cases'
import type { Run } from '@vostride/protocol/facts'
import { publicRecording } from '../inputs.ts'

// Use the saved input whenever possible. A generated case or a repair whose
// predecessor can be deleted needs its own private copy of the original.
export function replayInputs(originals: Recording[], published: Recording[], asked: Asked) {
  const inputs = originals.map((recording, i) => {
    if (isDeepStrictEqual(recording, published[i])) return null
    const index = asked.cases.findIndex(item => isDeepStrictEqual(recording.steps, item.recording.steps) &&
      isDeepStrictEqual(recording.control, item.recording.control) && isDeepStrictEqual(recording.readings, item.recording.readings))
    return index < 0 ? recording : index
  })
  if (inputs.some(item => item !== null)) return JSON.stringify(inputs)
}

export function restoreInputs(run: Pick<Run, 'attempts' | 'recordings'>, asked: Asked, text: string) {
  const inputs = parseData(text)
  if (!Array.isArray(inputs) || inputs.length !== run.recordings.length) throw new Error('Expected replay inputs for this run')
  return run.recordings.map((recording, i) => {
    const input: unknown = inputs[i]
    if (input === null) return recording
    const original = typeof input === 'number' ? asked.cases[input]?.recording : Recording.parse(input)
    if (!original) throw new Error('Missing case in the saved input')
    const restored = Recording.parse({ ...recording, steps: original.steps, readings: original.readings, ...(original.control && { control: original.control }) })
    if (!isDeepStrictEqual(publicRecording(restored, run.attempts, asked.recipe.environment), recording)) {
      throw new Error('The replay inputs do not match the saved steps')
    }
    return restored
  })
}
