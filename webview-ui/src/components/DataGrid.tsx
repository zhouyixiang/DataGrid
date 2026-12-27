import { createVirtualizer } from '@tanstack/solid-virtual';
import { createMemo, createSignal, For, type JSX, Show } from 'solid-js';
import type {
  CellValue,
  ExportFormat,
  ExportOptions,
  ExportScope,
  QueryColumn,
} from '../../../shared/models.js';

export interface DataGridProps {
  columns: QueryColumn[];
  rows: CellValue[][];
  defaultTableName?: string;
  allowFullExport?: boolean;
  editable?: boolean;
  isRowInserted?: (rowIndex: number) => boolean;
  isRowDeleted?: (rowIndex: number) => boolean;
  isCellEdited?: (rowIndex: number, colIndex: number) => boolean;
  onCellChange?: (rowIndex: number, colIndex: number, value: CellValue) => void;
  onActiveCellChange?: (rowIndex: number, colIndex: number) => void;
  onCopyFormatted?: (
    columns: QueryColumn[],
    rows: CellValue[][],
    options: ExportOptions
  ) => Promise<void>;
  onExport?: (
    columns: QueryColumn[],
    rows: CellValue[][],
    scope: ExportScope,
    options: ExportOptions
  ) => Promise<void>;
  extraToolbar?: () => JSX.Element;
}

const EXTRACTOR_OPTIONS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'tsv', label: 'TSV' },
  { value: 'csv', label: 'CSV' },
  { value: 'sql_insert', label: 'SQL INSERT' },
  { value: 'json', label: 'JSON' },
  { value: 'ndjson', label: 'NDJSON' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'html', label: 'HTML' },
  { value: 'xlsx', label: 'Excel (.xlsx)' },
];

const QUICK_COPY_FORMATS = EXTRACTOR_OPTIONS.filter((o) => o.value !== 'xlsx');

const ROW_HEIGHT = 24;
const ROW_NUM_WIDTH = 48;
const ROTATED_HEADER_WIDTH = 190;
const ROTATED_COL_WIDTH = 210;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function cellDisplayText(cell: CellValue | undefined): string {
  if (!cell || cell.kind === 'null') {
    return 'NULL';
  }
  if (cell.kind === 'binary') {
    return `0x${cell.previewHex}${cell.byteLength > cell.previewHex.length / 2 ? `… (${cell.byteLength}B)` : ''}`;
  }
  return cell.value;
}

function cellEditableText(cell: CellValue | undefined): string {
  if (!cell || cell.kind === 'null') {
    return '';
  }
  if (cell.kind === 'binary') {
    return cell.previewHex;
  }
  return cell.value;
}

function isNumericCell(col: QueryColumn | undefined): boolean {
  return (
    col?.canonicalType === 'number' ||
    col?.canonicalType === 'bigint' ||
    col?.canonicalType === 'decimal'
  );
}

function parseEditedValue(text: string, col: QueryColumn | undefined, previous: CellValue | undefined): CellValue {
  if (col?.canonicalType === 'bigint') {
    return { kind: 'bigint', value: text };
  }
  if (col?.canonicalType === 'decimal') {
    return { kind: 'decimal', value: text };
  }
  if (col?.canonicalType === 'number') {
    return { kind: 'number', value: text };
  }
  if (col?.canonicalType === 'json') {
    return { kind: 'json', value: text };
  }
  if (col?.canonicalType === 'datetime' || col?.canonicalType === 'date' || col?.canonicalType === 'time') {
    return { kind: 'datetime', value: text };
  }
  if (col?.canonicalType === 'boolean') {
    return { kind: 'boolean', value: text };
  }
  if (previous?.kind === 'binary') {
    return { kind: 'binary', previewHex: text.toUpperCase(), byteLength: Math.floor(text.length / 2) };
  }
  return { kind: 'text', value: text };
}

function defaultOptions(format: ExportFormat, tableName: string): ExportOptions {
  return {
    format,
    includeHeaders: true,
    delimiter: format === 'tsv' ? '\t' : ',',
    nullText: '',
    tableName: tableName || 'table_name',
    batchSize: 100,
    insertIgnore: false,
    prettyJson: true,
    utf8Bom: format === 'csv',
  };
}

export function DataGrid(props: DataGridProps) {
  let scrollRef: HTMLDivElement | undefined;

  const [rotated, setRotated] = createSignal(false);
  const [sortCol, setSortCol] = createSignal<number | null>(null);
  const [sortDir, setSortDir] = createSignal<'ascending' | 'descending'>('ascending');
  const [colWidths, setColWidths] = createSignal<Record<number, number>>({});
  const [activeCell, setActiveCell] = createSignal<{ row: number; col: number } | null>(null);
  const [selectedRows, setSelectedRows] = createSignal<Set<number>>(new Set());
  const [editingCell, setEditingCell] = createSignal<{ row: number; col: number } | null>(null);
  const [editingText, setEditingText] = createSignal('');
  const [inspectorOpen, setInspectorOpen] = createSignal(false);
  const [copyFormat, setCopyFormat] = createSignal<ExportFormat>('tsv');
  const [statusNotice, setStatusNotice] = createSignal('');

  // Export modal state
  const [exportOpen, setExportOpen] = createSignal(false);
  const [exportScope, setExportScope] = createSignal<ExportScope>('page');
  const [exportFormat, setExportFormat] = createSignal<ExportFormat>('csv');
  const [exportIncludeHeaders, setExportIncludeHeaders] = createSignal(true);
  const [exportDelimiter, setExportDelimiter] = createSignal(',');
  const [exportNullText, setExportNullText] = createSignal('');
  const [exportTableName, setExportTableName] = createSignal(props.defaultTableName ?? 'results');
  const [exportBatchSize, setExportBatchSize] = createSignal('100');
  const [exportInsertIgnore, setExportInsertIgnore] = createSignal(false);
  const [exportBom, setExportBom] = createSignal(true);
  const [exportBusy, setExportBusy] = createSignal(false);

  const getColWidth = (idx: number): number => {
    const custom = colWidths()[idx];
    if (custom) {
      return custom;
    }
    const nameLen = props.columns[idx]?.name.length ?? 10;
    return Math.min(Math.max(nameLen * 9 + 34, 110), 260);
  };

  // Ordered row indices (client-side sort maps display index -> original row index)
  const orderedIndices = createMemo(() => {
    const count = props.rows.length;
    const indices = Array.from({ length: count }, (_, i) => i);
    const sCol = sortCol();
    if (sCol === null) {
      return indices;
    }
    const factor = sortDir() === 'ascending' ? 1 : -1;
    const colDef = props.columns[sCol];
    const numeric = isNumericCell(colDef);

    indices.sort((a, b) => {
      const ca = props.rows[a]?.[sCol];
      const cb = props.rows[b]?.[sCol];
      const aNull = !ca || ca.kind === 'null';
      const bNull = !cb || cb.kind === 'null';
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      if (numeric) {
        const na = Number(ca.kind === 'binary' ? NaN : ca.value);
        const nb = Number(cb.kind === 'binary' ? NaN : cb.value);
        if (Number.isFinite(na) && Number.isFinite(nb)) {
          return factor * (na - nb);
        }
      }
      const sa = ca.kind === 'binary' ? ca.previewHex : ca.value;
      const sb = cb.kind === 'binary' ? cb.previewHex : cb.value;
      return factor * collator.compare(sa, sb);
    });
    return indices;
  });

  const handleSort = (colIdx: number) => {
    if (sortCol() === colIdx) {
      setSortDir((prev) => (prev === 'ascending' ? 'descending' : 'ascending'));
    } else {
      setSortCol(colIdx);
      setSortDir('ascending');
    }
    setStatusNotice(
      `Sorted by ${props.columns[colIdx]?.name ?? ''}, ${sortDir()}, ${props.rows.length} rows`
    );
  };

  const rowVirtualizer = createVirtualizer({
    get count() {
      return rotated() ? props.columns.length : orderedIndices().length;
    },
    getScrollElement: () => scrollRef ?? null,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const colVirtualizer = createVirtualizer({
    horizontal: true,
    get count() {
      return rotated() ? orderedIndices().length : props.columns.length;
    },
    getScrollElement: () => scrollRef ?? null,
    estimateSize: (index) => (rotated() ? ROTATED_COL_WIDTH : getColWidth(index)),
    overscan: 6,
  });

  const startResize = (e: MouseEvent, colIdx: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = getColWidth(colIdx);

    const onMove = (ev: MouseEvent) => {
      const next = Math.max(60, Math.min(800, startWidth + (ev.clientX - startX)));
      setColWidths((prev) => ({ ...prev, [colIdx]: next }));
      colVirtualizer.measure();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const selectCell = (origRow: number, colIdx: number, toggleRow = false) => {
    setActiveCell({ row: origRow, col: colIdx });
    props.onActiveCellChange?.(origRow, colIdx);
    if (toggleRow) {
      setSelectedRows((prev) => {
        const next = new Set(prev);
        if (next.has(origRow)) {
          next.delete(origRow);
        } else {
          next.add(origRow);
        }
        return next;
      });
    } else {
      setSelectedRows(new Set([origRow]));
    }
  };

  const beginEdit = (origRow: number, colIdx: number) => {
    if (!props.editable) {
      setInspectorOpen(true);
      return;
    }
    const cell = props.rows[origRow]?.[colIdx];
    setEditingCell({ row: origRow, col: colIdx });
    setEditingText(cellEditableText(cell));
  };

  const commitEdit = () => {
    const target = editingCell();
    if (!target) {
      return;
    }
    const colDef = props.columns[target.col];
    const prev = props.rows[target.row]?.[target.col];
    props.onCellChange?.(target.row, target.col, parseEditedValue(editingText(), colDef, prev));
    setEditingCell(null);
  };

  const getSelectedRowsData = (): CellValue[][] => {
    const sel = selectedRows();
    if (sel.size > 0) {
      return orderedIndices()
        .filter((orig) => sel.has(orig))
        .map((orig) => props.rows[orig] ?? []);
    }
    const act = activeCell();
    if (act) {
      return [props.rows[act.row] ?? []];
    }
    return orderedIndices().map((orig) => props.rows[orig] ?? []);
  };

  const copySelection = async (fmt?: ExportFormat) => {
    if (!props.onCopyFormatted) {
      return;
    }
    const chosen = fmt ?? copyFormat();
    const rows = getSelectedRowsData();
    const opts = defaultOptions(chosen, props.defaultTableName ?? 'results');
    await props.onCopyFormatted(props.columns, rows, opts);
    setStatusNotice(`Copied ${rows.length} row(s) as ${chosen.toUpperCase()}.`);
    setTimeout(() => setStatusNotice(''), 2500);
  };

  const buildExportOptions = (): ExportOptions => ({
    format: exportFormat(),
    includeHeaders: exportIncludeHeaders(),
    delimiter: exportDelimiter() || ',',
    nullText: exportNullText(),
    tableName: exportTableName().trim() || props.defaultTableName || 'results',
    batchSize: Math.max(1, Number.parseInt(exportBatchSize(), 10) || 100),
    insertIgnore: exportInsertIgnore(),
    prettyJson: true,
    utf8Bom: exportBom(),
  });

  const handleExportCopy = async () => {
    if (!props.onCopyFormatted) return;
    setExportBusy(true);
    try {
      const opts = buildExportOptions();
      const rows =
        exportScope() === 'selection'
          ? getSelectedRowsData()
          : orderedIndices().map((orig) => props.rows[orig] ?? []);
      await props.onCopyFormatted(props.columns, rows, opts);
      setStatusNotice(`Copied ${rows.length} row(s) as ${opts.format.toUpperCase()}.`);
      setExportOpen(false);
    } finally {
      setExportBusy(false);
    }
  };

  const handleExportFile = async () => {
    if (!props.onExport) return;
    setExportBusy(true);
    try {
      const opts = buildExportOptions();
      const rows =
        exportScope() === 'selection'
          ? getSelectedRowsData()
          : orderedIndices().map((orig) => props.rows[orig] ?? []);
      await props.onExport(props.columns, rows, exportScope(), opts);
      setExportOpen(false);
    } finally {
      setExportBusy(false);
    }
  };

  const activeCellValue = createMemo(() => {
    const act = activeCell();
    if (!act) return undefined;
    return props.rows[act.row]?.[act.col];
  });

  const activeColumn = createMemo(() => {
    const act = activeCell();
    if (!act) return undefined;
    return props.columns[act.col];
  });

  const inspectorText = createMemo(() => {
    const val = activeCellValue();
    if (!val || val.kind === 'null') return '';
    if (val.kind === 'binary') return val.previewHex;
    if (val.kind === 'json') {
      try {
        return JSON.stringify(JSON.parse(val.value), null, 2);
      } catch {
        return val.value;
      }
    }
    return val.value;
  });

  const headerOffsetWidth = () => (rotated() ? ROTATED_HEADER_WIDTH : ROW_NUM_WIDTH);
  const totalWidth = () => headerOffsetWidth() + colVirtualizer.getTotalSize();
  const totalHeight = () => rowVirtualizer.getTotalSize();

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !editingCell()) {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') {
        return;
      }
      e.preventDefault();
      void copySelection();
    }
  };

  return (
    <div class="dg-root" onKeyDown={onKeyDown}>
      {/* Grid Toolbar */}
      <div class="dg-toolbar">
        {props.extraToolbar?.()}
        <div class="dg-toolbar-group">
          <button
            type="button"
            class={`dg-tool-btn ${rotated() ? 'active' : ''}`}
            aria-pressed={rotated()}
            onClick={() => {
              setRotated((prev) => !prev);
              queueMicrotask(() => {
                rowVirtualizer.measure();
                colVirtualizer.measure();
              });
            }}
            title="Toggle Rotated (Transposed) View"
          >
            {rotated() ? '↻ Normal View' : '↻ Rotate View'}
          </button>
          <button
            type="button"
            class={`dg-tool-btn ${inspectorOpen() ? 'active' : ''}`}
            aria-pressed={inspectorOpen()}
            onClick={() => setInspectorOpen((prev) => !prev)}
            title="Inspect selected cell value"
          >
            Inspector
          </button>
        </div>

        <Show when={props.onCopyFormatted}>
          <div class="dg-toolbar-group">
            <label for="dg-copy-format" class="dg-meta">
              Copy as:
            </label>
            <select
              id="dg-copy-format"
              value={copyFormat()}
              onChange={(e) => setCopyFormat(e.currentTarget.value as ExportFormat)}
            >
              <For each={QUICK_COPY_FORMATS}>
                {(opt) => <option value={opt.value}>{opt.label}</option>}
              </For>
            </select>
            <button type="button" class="dg-tool-btn" onClick={() => void copySelection()}>
              Copy
            </button>
          </div>
        </Show>

        <Show when={props.onExport}>
          <button
            type="button"
            class="dg-tool-btn primary"
            onClick={() => {
              setExportTableName(props.defaultTableName ?? 'results');
              setExportOpen(true);
            }}
          >
            Export...
          </button>
        </Show>

        <div class="dg-toolbar-spacer" />
        <span class="dg-meta" role="status">
          {statusNotice() || `${props.rows.length} rows × ${props.columns.length} cols`}
        </span>
      </div>

      {/* Main Grid + Inspector Drawer */}
      <div class="dg-grid-layout">
        <div
          ref={scrollRef}
          class="dg-grid-scroll"
          role="region"
          aria-label="Query results data grid"
          tabIndex={0}
        >
          <div
            class="dg-grid-inner"
            style={{
              width: `${totalWidth()}px`,
              height: `${totalHeight() + 28}px`,
            }}
          >
            {/* Sticky header row */}
            <div class="dg-grid-header-row" style={{ width: `${totalWidth()}px` }}>
              <div
                class="dg-grid-corner"
                style={{
                  width: `${headerOffsetWidth()}px`,
                  'min-width': `${headerOffsetWidth()}px`,
                }}
              >
                {rotated() ? 'Column' : '#'}
              </div>

              <For each={colVirtualizer.getVirtualItems()}>
                {(vCol) => {
                  const isRot = rotated();
                  const colInfo = isRot ? undefined : props.columns[vCol.index];
                  const origRowIdx = isRot ? orderedIndices()[vCol.index] : vCol.index;
                  const isSorted = !isRot && sortCol() === vCol.index;
                  return (
                    <div
                      class="dg-grid-col-header"
                      style={{
                        left: `${headerOffsetWidth() + vCol.start}px`,
                        width: `${vCol.size}px`,
                      }}
                      aria-sort={isSorted ? sortDir() : undefined}
                    >
                      <Show
                        when={!isRot}
                        fallback={
                          <span class="dg-sort-btn" style={{ cursor: 'default' }}>
                            Row {origRowIdx + 1}
                          </span>
                        }
                      >
                        <button
                          type="button"
                          class="dg-sort-btn"
                          aria-description="Sortable"
                          onClick={() => handleSort(vCol.index)}
                        >
                          <span>
                            {colInfo?.name}
                            <span class="dg-col-type">{colInfo?.nativeType}</span>
                          </span>
                          <Show when={isSorted}>
                            <span class="dg-sort-indicator" aria-hidden="true">
                              {sortDir() === 'ascending' ? '▲' : '▼'}
                            </span>
                          </Show>
                        </button>
                        <div
                          class="dg-resize-handle"
                          onMouseDown={(e) => startResize(e, vCol.index)}
                        />
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>

            {/* Virtualized body rows */}
            <For each={rowVirtualizer.getVirtualItems()}>
              {(vRow) => {
                const isRot = rotated();
                const origRowForNormal = isRot ? -1 : orderedIndices()[vRow.index];
                const colInfoForRot = isRot ? props.columns[vRow.index] : undefined;

                return (
                  <div
                    class="dg-grid-row"
                    style={{
                      top: `${vRow.start + 28}px`,
                      width: `${totalWidth()}px`,
                    }}
                  >
                    <div
                      class={`dg-grid-row-num ${isRot ? 'rotated-col' : ''}`}
                      onClick={(e) => {
                        if (!isRot) {
                          selectCell(origRowForNormal, 0, e.ctrlKey || e.metaKey);
                        }
                      }}
                    >
                      <Show when={isRot} fallback={origRowForNormal + 1}>
                        <span>{colInfoForRot?.name}</span>
                        <span class="dg-col-type">{colInfoForRot?.nativeType}</span>
                      </Show>
                    </div>

                    <For each={colVirtualizer.getVirtualItems()}>
                      {(vCol) => {
                        const rowIdx = isRot ? orderedIndices()[vCol.index] : origRowForNormal;
                        const colIdx = isRot ? vRow.index : vCol.index;
                        const colDef = props.columns[colIdx];
                        const cell = props.rows[rowIdx]?.[colIdx];

                        const isActive = () =>
                          activeCell()?.row === rowIdx && activeCell()?.col === colIdx;
                        const isSelected = () => selectedRows().has(rowIdx);
                        const isEditing = () =>
                          editingCell()?.row === rowIdx && editingCell()?.col === colIdx;

                        const cellClasses = () => {
                          const cls = ['dg-grid-cell'];
                          if (!cell || cell.kind === 'null') cls.push('null');
                          if (cell?.kind === 'binary') cls.push('binary');
                          if (isNumericCell(colDef) && cell && cell.kind !== 'null') {
                            cls.push('number');
                          }
                          if (isSelected()) cls.push('selected');
                          if (isActive()) cls.push('active');
                          if (props.isRowDeleted?.(rowIdx)) cls.push('deleted');
                          else if (props.isRowInserted?.(rowIdx)) cls.push('inserted');
                          else if (props.isCellEdited?.(rowIdx, colIdx)) cls.push('edited');
                          return cls.join(' ');
                        };

                        return (
                          <div
                            class={cellClasses()}
                            style={{
                              left: `${headerOffsetWidth() + vCol.start}px`,
                              width: `${vCol.size}px`,
                            }}
                            title={cellDisplayText(cell)}
                            onClick={(e) => selectCell(rowIdx, colIdx, e.ctrlKey || e.metaKey)}
                            onDblClick={() => beginEdit(rowIdx, colIdx)}
                          >
                            <Show when={!isEditing()} fallback={
                              <input
                                type="text"
                                class="dg-cell-editor"
                                autofocus
                                value={editingText()}
                                onInput={(e) => setEditingText(e.currentTarget.value)}
                                onBlur={commitEdit}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitEdit();
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setEditingCell(null);
                                  }
                                }}
                              />
                            }>
                              {cellDisplayText(cell)}
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                );
              }}
            </For>
          </div>
        </div>

        {/* Value Inspector Drawer */}
        <Show when={inspectorOpen()}>
          <aside class="dg-inspector" aria-label="Cell value inspector">
            <div class="dg-inspector-header">
              <span>{activeColumn()?.name ?? 'Value Inspector'}</span>
              <button
                type="button"
                class="dg-tool-btn"
                onClick={() => setInspectorOpen(false)}
              >
                Close
              </button>
            </div>
            <Show
              when={activeCell()}
              fallback={<span class="dg-meta">Select a cell to inspect its value.</span>}
            >
              <span class="dg-meta">
                Type: {activeColumn()?.nativeType ?? 'unknown'} · Kind:{' '}
                {activeCellValue()?.kind ?? 'null'}
              </span>
              <textarea
                readOnly={!props.editable}
                value={inspectorText()}
                onInput={(e) => {
                  const act = activeCell();
                  if (!act || !props.editable) return;
                  props.onCellChange?.(
                    act.row,
                    act.col,
                    parseEditedValue(e.currentTarget.value, activeColumn(), activeCellValue())
                  );
                }}
              />
              <Show when={props.editable}>
                <button
                  type="button"
                  class="dg-tool-btn"
                  onClick={() => {
                    const act = activeCell();
                    if (!act) return;
                    props.onCellChange?.(act.row, act.col, { kind: 'null' });
                  }}
                >
                  Set NULL
                </button>
              </Show>
            </Show>
          </aside>
        </Show>
      </div>

      {/* Export Dialog Modal */}
      <Show when={exportOpen()}>
        <div
          class="dg-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dg-export-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setExportOpen(false);
          }}
        >
          <div class="dg-modal">
            <h2 id="dg-export-title">Export Data</h2>

            <div class="field">
              <label for="exp-format">Format</label>
              <select
                id="exp-format"
                value={exportFormat()}
                onChange={(e) => {
                  const fmt = e.currentTarget.value as ExportFormat;
                  setExportFormat(fmt);
                  if (fmt === 'tsv') setExportDelimiter('\t');
                  else if (fmt === 'csv') setExportDelimiter(',');
                }}
              >
                <For each={EXTRACTOR_OPTIONS}>
                  {(opt) => <option value={opt.value}>{opt.label}</option>}
                </For>
              </select>
            </div>

            <div class="field">
              <label for="exp-scope">Scope</label>
              <select
                id="exp-scope"
                value={exportScope()}
                onChange={(e) => setExportScope(e.currentTarget.value as ExportScope)}
              >
                <option value="page">Current result / page ({props.rows.length} rows)</option>
                <option value="selection">Selected rows ({selectedRows().size} rows)</option>
                <Show when={props.allowFullExport}>
                  <option value="all">Full table (streamed directly from DB)</option>
                </Show>
              </select>
            </div>

            <Show when={exportFormat() === 'sql_insert'}>
              <div class="form-row">
                <div class="field">
                  <label for="exp-table">Target Table Name</label>
                  <input
                    type="text"
                    id="exp-table"
                    value={exportTableName()}
                    onInput={(e) => setExportTableName(e.currentTarget.value)}
                  />
                </div>
                <div class="field">
                  <label for="exp-batch">Rows / INSERT</label>
                  <input
                    type="text"
                    id="exp-batch"
                    inputmode="numeric"
                    value={exportBatchSize()}
                    onInput={(e) => setExportBatchSize(e.currentTarget.value)}
                  />
                </div>
              </div>
              <label class="inline-check">
                <input
                  type="checkbox"
                  checked={exportInsertIgnore()}
                  onChange={(e) => setExportInsertIgnore(e.currentTarget.checked)}
                />
                Use INSERT IGNORE
              </label>
            </Show>

            <Show when={exportFormat() === 'csv' || exportFormat() === 'tsv'}>
              <div class="form-row">
                <div class="field">
                  <label for="exp-null">NULL Text</label>
                  <input
                    type="text"
                    id="exp-null"
                    placeholder="(empty)"
                    value={exportNullText()}
                    onInput={(e) => setExportNullText(e.currentTarget.value)}
                  />
                </div>
                <Show when={exportFormat() === 'csv'}>
                  <div class="field">
                    <label for="exp-delim">Delimiter</label>
                    <input
                      type="text"
                      id="exp-delim"
                      value={exportDelimiter()}
                      onInput={(e) => setExportDelimiter(e.currentTarget.value)}
                    />
                  </div>
                </Show>
              </div>
            </Show>

            <Show when={exportFormat() !== 'sql_insert' && exportFormat() !== 'json' && exportFormat() !== 'ndjson'}>
              <label class="inline-check">
                <input
                  type="checkbox"
                  checked={exportIncludeHeaders()}
                  onChange={(e) => setExportIncludeHeaders(e.currentTarget.checked)}
                />
                Include column headers
              </label>
            </Show>

            <Show when={exportFormat() === 'csv'}>
              <label class="inline-check">
                <input
                  type="checkbox"
                  checked={exportBom()}
                  onChange={(e) => setExportBom(e.currentTarget.checked)}
                />
                Include UTF-8 BOM (recommended for Excel)
              </label>
            </Show>

            <div class="dialog-footer">
              <button
                type="button"
                class="btn btn-secondary"
                onClick={() => setExportOpen(false)}
              >
                Cancel
              </button>
              <div class="footer-right">
                <Show when={exportFormat() !== 'xlsx' && exportScope() !== 'all' && props.onCopyFormatted}>
                  <button
                    type="button"
                    class="btn btn-secondary"
                    disabled={exportBusy()}
                    onClick={() => void handleExportCopy()}
                  >
                    Copy to Clipboard
                  </button>
                </Show>
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={exportBusy()}
                  onClick={() => void handleExportFile()}
                >
                  {exportBusy() ? 'Exporting...' : 'Save to File...'}
                </button>
              </div>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
