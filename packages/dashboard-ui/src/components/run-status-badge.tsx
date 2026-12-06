import { OutcomeBadge } from "@/components/outcome-badge"

export function RunStatusBadge({ status }: { status: string }) {
  return <OutcomeBadge status={status} />
}
