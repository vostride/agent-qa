import { OutcomeBadge } from "@/components/outcome-badge"

export function RunStatusBadge({
  status,
  className,
  focusable,
}: {
  status: string
  className?: string
  focusable?: boolean
}) {
  return <OutcomeBadge status={status} className={className} focusable={focusable} />
}
