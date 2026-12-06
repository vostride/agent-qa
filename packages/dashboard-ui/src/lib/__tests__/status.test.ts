import { afterEach, describe, expect, it } from 'vitest'

import { getRunFaviconState } from '@/hooks/use-run-status-favicon'
import i18n from '@/i18n'
import {
  finalStepStatusForRun,
  getRunStatusDescriptor,
  getStatusBadgeClassName,
  isTerminalRunStatus,
  normalizeRunStatus,
  normalizeStepStatus,
  outcomeBadgeLook,
  shouldRouteRunToLive,
  statusBadgeLook,
} from '@/lib/status'
import { routes } from '@/lib/routes'

describe('dashboard status normalization', () => {
  it('keeps timeout distinct while treating it as a failed terminal run', () => {
    expect(getRunStatusDescriptor('timeout')).toMatchObject({
      normalized: 'timeout',
      label: 'Timed out',
      terminal: true,
      tone: 'danger',
    })
    expect(getRunStatusDescriptor('timed_out')).toMatchObject({
      normalized: 'timeout',
      label: 'Timed out',
      terminal: true,
      tone: 'danger',
    })
    expect(finalStepStatusForRun('timeout')).toBe('failed')
  })

  it('preserves cancellation separately from failed and timeout states', () => {
    expect(getRunStatusDescriptor('cancelled')).toMatchObject({
      normalized: 'cancelled',
      label: 'Cancelled',
      terminal: true,
      tone: 'muted',
    })
    expect(getRunStatusDescriptor('canceled').normalized).toBe('cancelled')
    expect(finalStepStatusForRun('cancelled')).toBe('cancelled')
  })

  it('normalizes success, failure, and flaky terminal statuses', () => {
    expect(getRunStatusDescriptor('completed')).toMatchObject({
      normalized: 'passed',
      label: 'Passed',
      terminal: true,
      tone: 'success',
    })
    expect(getRunStatusDescriptor('failed')).toMatchObject({
      normalized: 'failed',
      label: 'Failed',
      terminal: true,
      tone: 'danger',
    })
  })

  it('routes only active runs to live execution', () => {
    expect(shouldRouteRunToLive('running')).toBe(true)
    expect(shouldRouteRunToLive('timeout')).toBe(false)
    expect(shouldRouteRunToLive('cancelled')).toBe(false)
    expect(shouldRouteRunToLive('failed')).toBe(false)
    expect(shouldRouteRunToLive('passed')).toBe(false)
    expect(isTerminalRunStatus('timeout')).toBe(true)
    expect(isTerminalRunStatus('running')).toBe(false)
    expect(routes.runDetailOrLive('run-timeout', 'timeout')).toBe('/runs/run-timeout')
    expect(routes.runDetailOrLive('run-cancelled', 'cancelled')).toBe('/runs/run-cancelled')
    expect(routes.runDetailOrLive('run-failed', 'failed')).toBe('/runs/run-failed')
    expect(routes.runDetailOrLive('run-running', 'running')).toBe('/runs/run-running/live')
  })

  // The shipped arms are pinned verbatim beside it, so adding `timeout` cannot re-spell them.
  it('BADGE-TIMEOUT-ARM: the one palette labels a timed-out run and leaves the six shipped arms byte-identical', () => {
    expect(statusBadgeLook('timeout')).toEqual({ label: 'Timed out', variant: 'destructive' })

    expect(statusBadgeLook('passed')).toEqual({
      label: 'Passed',
      className: 'bg-emerald-500/15 text-emerald-500 border-emerald-500/20',
    })
    expect(statusBadgeLook('failed')).toEqual({ label: 'Failed', variant: 'destructive' })
    expect(statusBadgeLook('healed')).toEqual({
      label: 'Healed',
      className: 'bg-amber-500/15 text-amber-500 border-amber-500/20',
    })
    expect(statusBadgeLook('flaky')).toEqual({
      label: 'Flaky',
      className: 'bg-amber-500/15 text-amber-500 border-amber-500/20',
    })
    expect(statusBadgeLook('skipped')).toEqual({ label: 'Skipped', variant: 'secondary' })
    expect(statusBadgeLook('cancelled')).toEqual({
      label: 'Cancelled',
      className: 'bg-muted text-muted-foreground border-border',
    })

    expect(statusBadgeLook('not-a-status')).toEqual({ label: 'not-a-status', variant: 'outline' })
  })

  it('keeps normalized danger and outline badges visually explicit', () => {
    expect(getStatusBadgeClassName('danger')).toContain('bg-destructive')
    expect(getStatusBadgeClassName('danger')).toContain('text-white')
    expect(getStatusBadgeClassName('danger')).not.toContain('bg-red-500/15')

    expect(getStatusBadgeClassName('outline')).toContain('border-border')
    expect(getStatusBadgeClassName('outline')).toContain('bg-transparent')
  })
})

describe('the timeout status badge', () => {
  it('both run status helpers label timeout Timed out', () => {
    expect(getRunStatusDescriptor('timeout')).toMatchObject({ label: 'Timed out', tone: 'danger' })
    expect(getRunStatusDescriptor('timed_out')).toMatchObject({ label: 'Timed out', tone: 'danger' })
    expect(statusBadgeLook('timeout').label).toBe('Timed out')
  })

  it('a run word flaky reads unknown while a step and a member keep flaky', () => {
    expect(normalizeRunStatus('flaky')).toBe('unknown')
    expect(getRunStatusDescriptor('flaky').normalized).toBe('unknown')
    expect(getRunFaviconState('flaky')).toBe('default')
    expect(normalizeStepStatus('flaky')).toBe('flaky')
    expect(statusBadgeLook('flaky').label).toBe('Flaky')
  })
})

describe('status words in another language', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en')
    i18n.removeResourceBundle('fr', 'translation')
  })

  it('reads a known status word in the current language and shows an unknown status as sent', async () => {
    i18n.addResourceBundle('fr', 'translation', { 'status.passed': 'Réussi' })
    await i18n.changeLanguage('fr')
    expect(statusBadgeLook('passed').label).toBe('Réussi')
    expect(getRunStatusDescriptor('passed').label).toBe('Réussi')
    expect(statusBadgeLook('some-new-status').label).toBe('some-new-status')

    await i18n.changeLanguage('en')
    expect(statusBadgeLook('passed').label).toBe('Passed')
  })
})

describe('what an outcome badge reads', () => {
  const passed = statusBadgeLook('passed')

  it('a passed status that is not flaky reads Passed with no icon', () => {
    expect(outcomeBadgeLook('passed', {})).toEqual(passed)
  })

  it('a passed status that is flaky reads Passed with the flaky icon', () => {
    expect(outcomeBadgeLook('passed', { flaky: true })).toEqual({ ...passed, qualifier: 'flaky' })
  })

  it('a healed status that is not flaky reads Passed in its fill with the healed icon', () => {
    expect(outcomeBadgeLook('healed', {})).toEqual({ ...passed, qualifier: 'healed' })
  })

  it('a healed status that is flaky reads Passed with the flaky icon', () => {
    expect(outcomeBadgeLook('healed', { flaky: true })).toEqual({ ...passed, qualifier: 'flaky' })
  })

  it('a failed status with no infrastructure cause reads Failed with no icon', () => {
    expect(outcomeBadgeLook('failed', {})).toEqual(statusBadgeLook('failed'))
  })

  it('a failed status with an infrastructure cause reads Failed with the infrastructure icon', () => {
    expect(outcomeBadgeLook('failed', { infrastructure: true })).toEqual({
      ...statusBadgeLook('failed'),
      qualifier: 'infrastructure',
    })
  })

  it('a timeout status with no infrastructure cause reads Timed out with no icon', () => {
    expect(outcomeBadgeLook('timeout', {})).toEqual(statusBadgeLook('timeout'))
  })

  it('a timeout status with an infrastructure cause reads Timed out with the infrastructure icon', () => {
    expect(outcomeBadgeLook('timeout', { infrastructure: true })).toEqual({
      label: 'Timed out',
      variant: 'destructive',
      qualifier: 'infrastructure',
    })
  })

  it('a failed status that is flaky reads Failed as it does with no facts', () => {
    expect(outcomeBadgeLook('failed', { flaky: true })).toEqual(statusBadgeLook('failed'))
  })

  it('a passed status with an infrastructure cause reads Passed as it does with no facts', () => {
    expect(outcomeBadgeLook('passed', { infrastructure: true })).toEqual(passed)
  })

  it.each(['skipped', 'cancelled', 'running', 'pending', 'not-a-status'])(
    'a %s status reads what its status badge reads, whatever the facts',
    (status) => {
      expect(outcomeBadgeLook(status, { flaky: true, infrastructure: true })).toEqual(
        statusBadgeLook(status),
      )
    },
  )
})
