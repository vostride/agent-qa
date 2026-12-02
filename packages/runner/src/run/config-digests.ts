// Computed once at the CLI root and carried verbatim, so run and handoff identity cannot fork.
export interface ConfigDigests {
  suiteConfigDigest: string
  testConfigDigest: string
}
