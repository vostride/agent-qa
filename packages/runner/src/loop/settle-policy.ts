export interface LoopSettlePolicy {
  // Extra polls after the first observation, which doubles as stateBefore.
  maxPolls: number
  planIntervalMs: number
  // Before the verifier and before an ending is judged.
  verifyIntervalMs: number
}

export const DEFAULT_LOOP_SETTLE_POLICY: LoopSettlePolicy = {
  maxPolls: 3,
  planIntervalMs: 0,
  verifyIntervalMs: 500,
}
