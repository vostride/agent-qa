import { useState, useEffect, useMemo, useCallback, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { useNavigate, Link } from "react-router"
import { routes } from "@/lib/routes"
import { toast } from "sonner"
import {
  type ColumnDef,
  columnVisibilityFeature,
  createPaginatedRowModel,
  createSortedRowModel,
  flexRender,
  rowPaginationFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_text,
  tableFeatures,
  useTable,
} from "@tanstack/react-table"
import { useTestsSearchParams } from "@/hooks/use-tests-search-params"
import { Plus, FileText, ArrowUpDown, Keyboard, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { SelectionCheckboxCell } from "@/components/table-selection-checkbox"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"
import { RunStatusBadge } from "@/components/run-status-badge"
import { TableSkeleton } from "@/components/page-skeleton"
import { EmptyState } from "@/components/empty-state"
import { BatchActionBar } from "@/components/batch-action-bar"
import { TestRunOptionsPopover } from "@/components/test-run-options-popover"
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts"
import { usePageTitle } from "@/hooks/use-page-title"
import { useSelectionQueue } from "@/hooks/use-selection-queue"
import {
  getSharedTestsSuitesColumnWidth,
  SHARED_TESTS_SUITES_COLUMN_IDS,
} from "@/pages/tests-suites-table-widths"
import { ShortcutLegend } from "@/components/shortcut-hints"
import { deleteTestFile, fetchTestFiles, fetchTestSummaries, purgeCache, triggerRun, type TestFileInfo, type TestSummary } from "@/lib/api"
import { memberStatus, runStatusClass } from "@/lib/status"
import { formatPercent } from "@/lib/format"
import { cn, formatDate } from "@/lib/utils"
import { useTranslation } from "@/i18n"
import type { TFunction } from "i18next"

interface TestRow {
  path: string
  name: string
  testId: string | null
  targetName: string | null
  platform: string | null
  // False until the batch read names this file; its cells stay empty and no status filter lists it.
  historyKnown: boolean
  lastRunStatus: string | null
  lastRun: TestSummary["lastRun"]
  passRate: number | null
  passCount: number
  completedRunCount: number
}

function formatPlatformLabel(platform: string | null): string {
  if (!platform) return "\u2014"
  return platform === "ios" ? "iOS" : platform.charAt(0).toUpperCase() + platform.slice(1)
}

function normalizeTestPath(path: string): string {
  return path.replace(/\\/g, "/")
}

function stripDisplayPrefix(path: string): string {
  const parts = normalizeTestPath(path).split("/").filter(Boolean)
  return parts.length > 1 ? parts.slice(1).join("/") : parts[0] ?? path
}

function getRunTimestamp(run: TestSummary["lastRun"]): string {
  return run?.createdAt || run?.startedAt || ""
}

function getHeaderClassName(columnId: string) {
  return cn(
    "h-10 bg-background text-[13px] font-medium text-foreground/90",
    columnId === "select" ? "px-2 text-center" : "px-3",
    (columnId === "passRate" || columnId === "lastRun") && "text-right",
  )
}

function getCellClassName(columnId: string) {
  return cn(
    "py-2 align-top",
    columnId === "select" && "px-2",
    columnId === "name" && "max-w-0 px-3",
    (columnId === "target" || columnId === "targetName") && "max-w-0 px-3",
    columnId === "platform" && "px-3",
    columnId === "passRate" && "px-3 text-right",
    columnId === "lastRun" && "max-w-0 px-3 text-right",
  )
}

function getRowClassName({
  isActive,
  isBatchSelected,
}: {
  isActive: boolean
  isBatchSelected: boolean
}) {
  return cn(
    "cursor-pointer outline-none hover:bg-muted/20 focus-visible:bg-primary/10 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/60",
    isBatchSelected && !isActive && "bg-muted/20",
    isActive && "bg-primary/10 ring-1 ring-inset ring-primary/60",
  )
}

const testsTableFeatures = tableFeatures({
  columnVisibilityFeature,
  rowSortingFeature,
  rowPaginationFeature,
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, text: sortFn_text },
})

const buildColumns = (t: TFunction): ColumnDef<typeof testsTableFeatures, TestRow>[] => [
  {
    accessorKey: "name",
    header: ({ column }) => (
      <Button
        variant="ghost"
        className="-ml-4"
        onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
      >
        {t("tests.list.column.testName")}
        <ArrowUpDown className="ml-2 h-4 w-4" />
      </Button>
    ),
    cell: ({ row }) => (
      <div className="min-w-0 space-y-0.5">
        <span className="block whitespace-normal break-words text-sm font-medium leading-snug text-foreground">
          {row.getValue("name") as string}
        </span>
        <span className="block whitespace-normal break-all text-xs leading-snug text-muted-foreground">
          {stripDisplayPrefix(row.original.path)}
        </span>
      </div>
    ),
  },
  {
    accessorKey: "targetName",
    header: ({ column }) => (
      <Button
        variant="ghost"
        className="-ml-4"
        onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
      >
        {t("tests.list.column.target")}
        <ArrowUpDown className="ml-2 h-4 w-4" />
      </Button>
    ),
    cell: ({ row }) => (
      <span className="block whitespace-normal break-words text-sm leading-snug text-muted-foreground">
        {row.original.targetName ?? t("tests.list.noTarget")}
      </span>
    ),
  },
  {
    accessorKey: "platform",
    header: ({ column }) => (
      <Button
        variant="ghost"
        className="-ml-4"
        onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
      >
        {t("tests.list.column.platform")}
        <ArrowUpDown className="ml-2 h-4 w-4" />
      </Button>
    ),
    cell: ({ row }) => (
      <span className="text-sm text-muted-foreground">
        {formatPlatformLabel(row.getValue("platform") as string | null)}
      </span>
    ),
  },
  {
    accessorKey: "passRate",
    header: ({ column }) => (
      <Button
        variant="ghost"
        className="-ml-4"
        onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
      >
        {t("tests.list.column.passRate")}
        <ArrowUpDown className="ml-2 h-4 w-4" />
      </Button>
    ),
    cell: ({ row }) => {
      if (!row.original.historyKnown) return null
      if (row.original.passRate === null) {
        return (
          <div className="space-y-0.5 text-right">
            <div className="text-sm font-medium text-foreground">{"\u2014"}</div>
            <div className="text-xs tabular-nums text-muted-foreground">{t("tests.list.completed", { count: 0 })}</div>
          </div>
        )
      }
      return (
        <div className="space-y-0.5 text-right">
          <div className="text-sm font-medium tabular-nums text-foreground">
            {formatPercent(row.original.passRate)}
          </div>
          <div className="text-xs tabular-nums text-muted-foreground">
            {row.original.passCount}/{row.original.completedRunCount}
          </div>
        </div>
      )
    },
  },
  {
    id: "lastRun",
    accessorFn: (row) => getRunTimestamp(row.lastRun),
    header: ({ column }) => (
      <div className="flex items-center justify-end">
        <Button
          variant="ghost"
          className="h-auto justify-end px-0 text-[13px] font-medium text-foreground/90 hover:bg-transparent"
          onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
        >
          {t("tests.list.column.lastRun")}
          <ArrowUpDown className="ml-2 h-4 w-4" />
        </Button>
      </div>
    ),
    cell: ({ row }) => {
      if (!row.original.historyKnown) return null
      if (!row.original.lastRun) {
        return <span className="block text-sm text-muted-foreground">{t("tests.list.noRuns")}</span>
      }

      return (
        <Link
          to={routes.runDetail(row.original.lastRun.id)}
          className="relative z-10 flex w-full flex-col items-end gap-1 rounded-sm text-right focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
          onClick={(event) => event.stopPropagation()}
        >
          {row.original.lastRunStatus === null
            ? <span className="text-muted-foreground">{"\u2014"}</span>
            : <RunStatusBadge status={row.original.lastRunStatus} focusable={false} />}
          <span className="whitespace-normal break-words text-xs leading-snug text-muted-foreground">
            {formatDate(getRunTimestamp(row.original.lastRun))}
          </span>
        </Link>
      )
    },
    sortFn: (rowA, rowB) => getRunTimestamp(rowA.original.lastRun).localeCompare(getRunTimestamp(rowB.original.lastRun)),
  },
]

export default function TestsPage() {
  const { t } = useTranslation()
  usePageTitle(t("tests.list.title"))
  const columns = useMemo(() => buildColumns(t), [t])
  const [files, setFiles] = useState<TestFileInfo[]>([])
  const [summaries, setSummaries] = useState<Map<string, TestSummary> | null>(null)
  const [targetOptions, setTargetOptions] = useState<string[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [batchLoading, setBatchLoading] = useState(false)
  const [runOptionsOpen, setRunOptionsOpen] = useState(false)
  const [useCache, setUseCache] = useState(true)
  const navigate = useNavigate()

  useEffect(() => {
    let cancelled = false

    const summaryRead = fetchTestSummaries()
      .then((answer) => (Array.isArray(answer?.tests) ? answer.tests : null))
      .catch(() => null)

    Promise.all([fetchTestFiles(), summaryRead])
      .then(([filesData, summaryRows]) => {
        if (!cancelled) {
          setFiles(filesData.files)
          setTargetOptions(filesData.targets ?? [])
          setSummaries(summaryRows === null
            ? null
            : new Map(summaryRows.map((summary) => [normalizeTestPath(summary.path), summary])))
          if (summaryRows === null) toast.error(t("tests.list.loadHistoryFailed"))
        }
      })
      .catch(() => {
        if (!cancelled) toast.error(t("tests.list.loadFilesFailed"))
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [])

  const {
    search,
    status,
    platform,
    target,
    page,
    sorting,
    pagination,
    onSortingChange,
    onPaginationChange,
    setSearch,
    setStatus,
    setPlatform,
    setTarget,
    setPage,
  } = useTestsSearchParams()
  const [selectedIndex, setSelectedIndex] = useState(-1)
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([])

  // Every per-row figure is the server's, over the row's viewer reference.
  const data: TestRow[] = useMemo(() => files.map((file) => {
    const summary = summaries?.get(normalizeTestPath(file.path))
    const lastRun = summary?.lastRun ?? null
    return {
      path: file.path,
      name: file.name,
      testId: file.testId,
      targetName: file.targetName,
      platform: file.platform,
      historyKnown: summary !== undefined,
      lastRunStatus: lastRun ? memberStatus(lastRun.status, lastRun.memberOutcome) : null,
      lastRun,
      passRate: summary && summary.passRate !== null ? Math.round(summary.passRate * 100) : null,
      passCount: summary?.passed ?? 0,
      completedRunCount: summary?.decided ?? 0,
    }
  }), [files, summaries])

  const filteredData = useMemo(() => {
    let result = data
    if (search) {
      const query = search.toLowerCase()
      result = result.filter((row) => {
        const targetName = row.targetName?.toLowerCase() ?? ""
        return row.name.toLowerCase().includes(query)
          || row.path.toLowerCase().includes(query)
          || targetName.includes(query)
      })
    }
    if (status === "no-runs") {
      result = result.filter((row) => row.historyKnown && row.lastRun === null)
    } else if (status) {
      const chosen = runStatusClass(status)
      result = result.filter((row) => row.historyKnown && chosen !== undefined && runStatusClass(row.lastRunStatus ?? "") === chosen)
    }
    if (platform) {
      result = result.filter((row) => row.platform === platform)
    }
    if (target) {
      result = result.filter((row) => row.targetName === target)
    }
    return result
  }, [data, search, status, platform, target])

  const selectionQueue = useSelectionQueue({
    items: data,
    getId: (row) => row.path,
    visibleIds: filteredData.map((row) => row.path),
  })

  const availableTargets = useMemo(
    () => Array.from(new Set(
      [target, ...targetOptions, ...data.map((row) => row.targetName ?? "")]
        .filter((value): value is string => Boolean(value)),
    )),
    [data, target, targetOptions],
  )

  const selectColumn: ColumnDef<typeof testsTableFeatures, TestRow> = {
    id: "select",
    header: ({ table: headerTable }) => (
      <div className="flex items-center justify-center">
        <SelectionCheckboxCell
          checked={selectionQueue.getVisibleSelectionState(
            headerTable.getRowModel().rows.map((row) => row.original.path),
          )}
          onCheckedChange={(checked) => selectionQueue.setItemsSelected(
            headerTable.getRowModel().rows.map((row) => row.original),
            checked,
          )}
          ariaLabel={t("tests.list.selectAll")}
        />
      </div>
    ),
    cell: ({ row }) => (
      <SelectionCheckboxCell
        checked={selectionQueue.isSelected(row.original.path)}
        onCheckedChange={(checked) => selectionQueue.setItemSelected(row.original, checked)}
      />
    ),
    enableSorting: false,
  }

  const selectedPaths = selectionQueue.selectedIds
  const selectedTests = selectionQueue.selectedItems

  const clearQueue = useCallback(() => {
    selectionQueue.clearSelection()
    setRunOptionsOpen(false)
    setUseCache(true)
  }, [selectionQueue])

  const handleRun = useCallback(async () => {
    if (selectedPaths.length === 0) return
    setBatchLoading(true)
    try {
      const results = await Promise.allSettled(
        selectedPaths.map((path) => triggerRun({
          file: path,
          noCache: !useCache,
        })),
      )
      const succeeded = results.filter((r) => r.status === "fulfilled").length
      const failed = results.length - succeeded
      if (failed > 0) {
        toast.error(t("tests.list.queuedWithFailures", { count: succeeded, failed }))
      } else {
        toast.success(t("tests.list.queued", { count: succeeded }))
      }
      setRunOptionsOpen(false)
    } finally {
      setBatchLoading(false)
    }
  }, [selectedPaths, useCache, t])

  const handlePurgeAllCachedPlans = useCallback(async () => {
    setBatchLoading(true)
    try {
      const { purged } = await purgeCache()
      toast.success(t("tests.list.purged", { count: purged }))
    } catch (err) {
      toast.error(t("tests.list.purgeFailed", { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBatchLoading(false)
    }
  }, [t])

  const handleBatchDelete = useCallback(async () => {
    if (selectedTests.length === 0) return

    setBatchLoading(true)
    try {
      const results = await Promise.allSettled(
        selectedTests.map((test) => {
          if (!test.testId) {
            return Promise.reject(new Error(`Missing test id for ${test.path}`))
          }
          return deleteTestFile(test.testId)
        }),
      )

      const deletedTests = selectedTests.filter((_, index) => results[index]?.status === "fulfilled")
      const deletedPaths = new Set(deletedTests.map((test) => test.path))
      const failedCount = results.length - deletedTests.length

      if (deletedTests.length > 0) {
        selectionQueue.setItemsSelected(deletedTests, false)
        setFiles((current) => current.filter((file) => !deletedPaths.has(file.path)))
        setRunOptionsOpen(false)
      }

      if (failedCount > 0) {
        toast.error(t("tests.list.deletedWithFailures", { count: deletedTests.length, failed: failedCount }))
      } else {
        toast.success(t("tests.list.deleted", { count: deletedTests.length }))
      }
    } finally {
      setBatchLoading(false)
    }
  }, [selectedTests, selectionQueue, t])

  const table = useTable({
    features: testsTableFeatures,
    data: filteredData,
    columns: [selectColumn, ...columns],
    onSortingChange,
    onPaginationChange,
    getRowId: (row) => row.path,
    state: { sorting, pagination },
  })

  const visibleRows = table.getRowModel().rows
  const hiddenCount = selectionQueue.hiddenCount
  const searchValue = search

  useEffect(() => {
    if (isLoading) return
    const pageCount = Math.max(1, Math.ceil(filteredData.length / pagination.pageSize))
    if (page > pageCount) {
      setPage(pageCount)
    }
  }, [filteredData.length, isLoading, page, pagination.pageSize, setPage])

  const handleSearchChange = useCallback((query: string) => {
    setSearch(query)
    setSelectedIndex(-1)
  }, [setSearch])

  const shortcuts = useMemo(() => {
    const next = () => setSelectedIndex((i) => Math.min(i + 1, visibleRows.length - 1))
    const prev = () => setSelectedIndex((i) => Math.max(i - 1, 0))
    return {
      j: next,
      arrowdown: next,
      k: prev,
      arrowup: prev,
      enter: (e: KeyboardEvent) => {
        if (selectedIndex >= 0 && visibleRows[selectedIndex]) {
          const row = visibleRows[selectedIndex].original
          const href = routes.testView(row.testId ?? row.path)
          if (e.metaKey || e.ctrlKey) {
            window.open(href, '_blank')
          } else {
            navigate(href)
          }
        }
      },
    }
  }, [visibleRows, selectedIndex, navigate])
  useKeyboardShortcuts(shortcuts)

  useEffect(() => {
    if (selectedIndex < 0) return
    const row = rowRefs.current[selectedIndex]
    if (row && document.activeElement !== row) {
      row.focus()
    }
  }, [selectedIndex, visibleRows.length])

  const handleRowOpen = useCallback((row: TestRow, event?: ReactKeyboardEvent<HTMLTableRowElement>) => {
    if (event) {
      event.preventDefault()
    }
    navigate(routes.testView(row.testId ?? row.path))
  }, [navigate])

  if (isLoading) return <TableSkeleton />

  if (files.length === 0) {
    return (
      <div data-tour-id="tour-tests-table">
        <EmptyState
          icon={FileText}
          title={t("tests.list.empty.title")}
          description={t("tests.list.empty.description")}
          actionLabel={t("tests.list.empty.action")}
          onAction={() => navigate(routes.testNew)}
        />
      </div>
    )
  }

  const filteredCount = filteredData.length
  const pageIndex = pagination.pageIndex
  const pageSize = pagination.pageSize
  const start = pageIndex * pageSize + 1
  const end = Math.min(start + pageSize - 1, filteredCount)

  return (
    <TooltipProvider>
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">{t("tests.list.title")}</h1>
          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={t("tests.list.shortcuts.label")}>
                  <Keyboard className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="p-3">
                <ShortcutLegend
                  hints={[
                    { key: "J / ↓", label: t("tests.list.shortcuts.nextRow") },
                    { key: "K / ↑", label: t("tests.list.shortcuts.previousRow") },
                    { key: "Enter", label: t("tests.list.shortcuts.openTest") },
                    { key: "⌘+Enter", label: t("tests.list.shortcuts.openInNewTab") },
                  ]}
                />
              </TooltipContent>
            </Tooltip>
            <Button size="sm" data-tour-id="tour-tests-new" onClick={() => navigate(routes.testNew)}>
              <Plus className="size-4" />
              {t("tests.list.newTest")}
            </Button>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Input
            placeholder={t("tests.list.search")}
            value={searchValue}
            onChange={(e) => handleSearchChange(e.target.value)}
            className="max-w-[220px]"
          />
          <Select value={status || "all"} onValueChange={(v) => { setStatus(v === "all" ? "" : v); setSelectedIndex(-1) }}>
            <SelectTrigger className="min-w-[150px]">
              <SelectValue placeholder={t("tests.list.filter.allStatuses")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("tests.list.filter.allStatuses")}</SelectItem>
              <SelectItem value="passed">{t("status.passed")}</SelectItem>
              <SelectItem value="failed">{t("status.failed")}</SelectItem>
              <SelectItem value="running">{t("status.running")}</SelectItem>
              <SelectItem value="no-runs">{t("tests.list.filter.noRuns")}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={platform || "all"} onValueChange={(v) => { setPlatform(v === "all" ? "" : v); setSelectedIndex(-1) }}>
            <SelectTrigger className="min-w-[140px]">
              <SelectValue placeholder={t("tests.list.filter.allPlatforms")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("tests.list.filter.allPlatforms")}</SelectItem>
              <SelectItem value="web">Web</SelectItem>
              <SelectItem value="android">Android</SelectItem>
              <SelectItem value="ios">iOS</SelectItem>
            </SelectContent>
          </Select>
          <Select value={target || "all"} onValueChange={(v) => { setTarget(v === "all" ? "" : v); setSelectedIndex(-1) }}>
            <SelectTrigger className="w-[180px]">
              <SelectValue placeholder={t("tests.list.filter.allTargets")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("tests.list.filter.allTargets")}</SelectItem>
              {availableTargets.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <ScrollArea data-tour-id="tour-tests-table" className="rounded-md border">
          <Table className="min-w-full table-fixed">
            <colgroup>
              {SHARED_TESTS_SUITES_COLUMN_IDS.map((columnId) => {
                const width = getSharedTestsSuitesColumnWidth(columnId)
                return (
                <col
                  key={columnId}
                  data-column-id={columnId}
                  style={width ? { width } : undefined}
                />
                )
              })}
            </colgroup>
            <TableHeader>
              {table.getHeaderGroups().map((headerGroup) => (
                <TableRow key={headerGroup.id} className="hover:bg-transparent">
                  {headerGroup.headers.map((header) => (
                    <TableHead key={header.id} className={getHeaderClassName(header.column.id)}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(
                            header.column.columnDef.header,
                            header.getContext()
                          )}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {visibleRows.length ? (
                visibleRows.map((row, idx) => {
                  const rowIsActive = idx === selectedIndex
                  const rowIsSelected = selectionQueue.isSelected(row.original.path)

                  return (
                    <TableRow
                      key={row.id}
                      ref={(element) => {
                        rowRefs.current[idx] = element
                      }}
                      data-runs-row-surface={row.id}
                      tabIndex={rowIsActive ? 0 : -1}
                      aria-selected={rowIsActive}
                      className={getRowClassName({
                        isActive: rowIsActive,
                        isBatchSelected: rowIsSelected,
                      })}
                      onClick={() => handleRowOpen(row.original)}
                      onFocus={() => setSelectedIndex(idx)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          handleRowOpen(row.original, event)
                        }
                      }}
                    >
                      {row.getVisibleCells().map((cell) => {
                        const isSelect = cell.column.id === "select"
                        return (
                          <TableCell
                            key={cell.id}
                            className={cn(getCellClassName(cell.column.id), isSelect && "relative z-10")}
                          >
                            {flexRender(
                              cell.column.columnDef.cell,
                              cell.getContext()
                            )}
                          </TableCell>
                        )
                      })}
                    </TableRow>
                  )
                })
              ) : (
                <TableRow>
                  <TableCell
                    colSpan={columns.length + 1}
                    className="h-24 text-center"
                  >
                    {t("tests.list.noMatches")}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>

        <div className="flex items-center justify-between px-2">
          <p className="text-sm text-muted-foreground">
            {filteredCount === 0
              ? t("tests.list.empty.title")
              : searchValue || status || platform || target
                ? t("tests.list.showingFiltered", { start, end, shown: filteredCount, total: data.length })
                : t("tests.list.showing", { start, end, shown: filteredCount })}
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => table.previousPage()}
              disabled={!table.getCanPreviousPage()}
            >
              {t("tests.list.previous")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => table.nextPage()}
              disabled={!table.getCanNextPage()}
            >
              {t("common.nextPage")}
            </Button>
          </div>
        </div>

        <BatchActionBar
          selectedCount={selectionQueue.selectedCount}
          summaryMeta={hiddenCount > 0 ? t("tests.list.hiddenByFilters", { count: hiddenCount }) : undefined}
          secondaryIcon={<X className="size-4" />}
          secondaryAriaLabel={t("tests.list.clearQueue")}
          onDelete={handleBatchDelete}
          actionSlot={(
            <div className="flex items-center gap-2">
              <TestRunOptionsPopover
                selectedCount={selectionQueue.selectedCount}
                hiddenCount={hiddenCount}
                useCache={useCache}
                open={runOptionsOpen}
                onOpenChange={setRunOptionsOpen}
                onUseCacheChange={setUseCache}
                onRun={handleRun}
                disabled={batchLoading}
              />
              <Button
                variant="outline"
                size="sm"
                onClick={handlePurgeAllCachedPlans}
                disabled={batchLoading}
              >
                {t("common.run.purgeCache")}
              </Button>
            </div>
          )}
          onCancel={clearQueue}
          isRunning={batchLoading}
        />
      </div>
    </TooltipProvider>
  )
}
