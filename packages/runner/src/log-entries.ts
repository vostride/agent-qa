export interface AccessibilityViolation {
  ruleId: string
  impact: 'minor' | 'moderate' | 'serious' | 'critical'
  description: string
  help: string
  helpUrl: string
  nodes: Array<{
    html: string
    target: string[]
  }>
}

export interface ConsoleLogEntry {
  level: string
  text: string
  location?: { url: string; lineNumber: number; columnNumber: number }
  timestamp: number
}

export interface NetworkLogEntry {
  url: string
  method: string
  status: number
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  body?: string
  requestBody?: string
  startTime: number
  endTime: number
  timing?: Record<string, number>
}
