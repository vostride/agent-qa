import { useState } from 'react'
import { Info, RotateCcwClock, X, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/i18n'
import {
  RUN_NOTICE_COPY,
  attemptsNotKeptDismissKey,
  runNoticeDismissKey,
} from '@/lib/run-notice-view'

function DismissibleNotice({ marker, storageKey, Icon, message }: {
  marker: 'data-run-notice' | 'data-attempts-not-kept'
  storageKey: string
  Icon: LucideIcon
  message: string
}) {
  const [dismissed, setDismissed] = useState(() => {
    try { return sessionStorage.getItem(storageKey) === 'true' } catch { return false }
  })
  if (dismissed) return null
  return (
    <div
      {...{ [marker]: true }}
      role='status'
      className='flex items-center gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground'
    >
      <Icon className='h-4 w-4 shrink-0' aria-hidden='true' />
      <span className='min-w-0 flex-1'>{message}</span>
      <Button size='icon-sm' variant='ghost' className='shrink-0' aria-label={RUN_NOTICE_COPY.dismiss} onClick={() => {
        setDismissed(true)
        try {
          sessionStorage.setItem(storageKey, 'true')
        } catch { /* Dismissal still works without storage. */ }
      }}>
        <X className='h-4 w-4' aria-hidden='true' />
      </Button>
    </div>
  )
}

export function RunNotice({ runId }: { runId: string }) {
  return (
    <DismissibleNotice
      marker='data-run-notice'
      storageKey={runNoticeDismissKey(runId)}
      Icon={RotateCcwClock}
      message={RUN_NOTICE_COPY.message}
    />
  )
}

export function AttemptsNotKeptNotice({ runId }: { runId: string }) {
  const { t } = useTranslation()
  return (
    <DismissibleNotice
      marker='data-attempts-not-kept'
      storageKey={attemptsNotKeptDismissKey(runId)}
      Icon={Info}
      message={t('runDetail.attempts.notKept')}
    />
  )
}
