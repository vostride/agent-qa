import type * as React from "react"
import { RefreshCw, ShieldCheck, Unplug, type LucideIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useTranslation } from "@/i18n"
import { outcomeBadgeLook, type OutcomeQualifier } from "@/lib/status"
import { cn } from "@/lib/utils"

const QUALIFIER_ICONS: Record<OutcomeQualifier, LucideIcon> = {
  flaky: RefreshCw,
  healed: ShieldCheck,
  infrastructure: Unplug,
}

export interface OutcomeBadgeProps extends Omit<React.ComponentProps<"span">, "children"> {
  status: string
  flaky?: boolean
  infrastructure?: boolean
  hint?: readonly string[]
  side?: React.ComponentProps<typeof TooltipContent>["side"]
  align?: React.ComponentProps<typeof TooltipContent>["align"]
  focusable?: boolean
}

export function OutcomeBadge({
  status,
  flaky,
  infrastructure,
  hint = [],
  className,
  side,
  align,
  focusable = true,
  ...rest
}: OutcomeBadgeProps) {
  const { t } = useTranslation()
  const { label, qualifier, className: lookClassName, ...look } = outcomeBadgeLook(status, {
    flaky,
    infrastructure,
  })
  const badgeClassName = cn(lookClassName, className)

  if (!qualifier) {
    return (
      <Badge {...look} {...rest} className={badgeClassName}>
        {label}
      </Badge>
    )
  }

  const Icon = QUALIFIER_ICONS[qualifier]
  const sentences = status === "healed" ? [...hint, t("status.hint.healed")] : hint

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            data-slot="badge"
            tabIndex={focusable ? 0 : undefined}
            {...look}
            {...rest}
            data-outcome-qualifier={qualifier}
            className={badgeClassName}
          >
            <Icon aria-hidden="true" />
            {label}
          </Badge>
        </TooltipTrigger>
        <TooltipContent
          side={side}
          align={align}
          className={cn("max-w-64 text-left", sentences.length > 1 && "flex flex-col gap-1")}
        >
          {sentences.map((sentence, index) => (
            <span key={index}>{sentence}</span>
          ))}
        </TooltipContent>
      </Tooltip>
      <span className="sr-only">
        {sentences.map((sentence, index) => (
          <span key={index} className="block">
            {sentence}
          </span>
        ))}
      </span>
    </>
  )
}
