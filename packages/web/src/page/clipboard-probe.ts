// The clipboard read-back probe's page functions, run in the probe page only. The installer
// defines the probe on window; the other two reach it there by its name.

type ProbeStatus = 'none' | 'read' | 'unreadable'

type ProbeHost = {
  readonly __agentQaReadback: {
    readonly status: ProbeStatus
    snapshot(): Promise<ProbeStatus>
    compare(finalText: string): Promise<number>
  }
}

// Runs once in the probe page. The pre-image lives only in this closure; readText is looked up at
// call time.
export function installProbeReadback() {
  let preImage: string | undefined
  let status: ProbeStatus = 'none'
  const read = async (): Promise<string | undefined> => {
    try {
      const text: unknown = await navigator.clipboard.readText()
      return typeof text === 'string' ? text : undefined
    } catch {
      return undefined
    }
  }
  const readback: ProbeHost['__agentQaReadback'] = Object.freeze({
    get status() {
      return status
    },
    async snapshot() {
      preImage = undefined
      status = 'none'
      const text = await read()
      if (text === undefined) {
        status = 'unreadable'
      } else {
        preImage = text
        status = 'read'
      }
      return status
    },
    async compare(finalText: string) {
      if (status !== 'read') return -2
      const now = await read()
      if (now === undefined) return -2
      if (now === preImage) return -3
      return now === finalText ? 1 : 0
    },
  })
  Object.defineProperty(window, '__agentQaReadback', { value: readback })
}

export function snapshotProbe() {
  return (window as typeof window & ProbeHost).__agentQaReadback.snapshot()
}

export function compareWithProbe(finalText: string) {
  return (window as typeof window & ProbeHost).__agentQaReadback.compare(finalText)
}
