import { DEFAULT_VIDEO_MODE, VIDEO_MODES } from "@vostride/agent-qa-schema"

import { ConfigField, type ConfigFieldTarget } from "@/components/config-manager/config-field"
import { VIDEO_FIELD_HELP, VIDEO_FIELD_LABELS, VIDEO_MODE_LABELS } from "@/lib/config-copy"

const VIDEO_FIELD: ConfigFieldTarget = {
  segments: ["use", "video"],
  tab: "execution",
  pattern: "use.video",
}

function modeOptions() {
  return VIDEO_MODES.map((mode) => ({ value: mode, label: VIDEO_MODE_LABELS[mode] }))
}

export function VideoSection() {
  return (
    <ConfigField
      field={VIDEO_FIELD}
      label={VIDEO_FIELD_LABELS.mode}
      kind="select"
      help={VIDEO_FIELD_HELP.mode}
      options={modeOptions()}
      placeholder={VIDEO_MODE_LABELS[DEFAULT_VIDEO_MODE]}
    />
  )
}
