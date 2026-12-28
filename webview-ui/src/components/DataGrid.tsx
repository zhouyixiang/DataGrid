import { createVirtualizer } from '@tanstack/solid-virtual';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import type {
  CellValue,
  ColumnInfo,
  ExportFormat,
  ExportOptions,
  ExportScope,
  QueryColumn,
} from '../../../shared/models.js';

export interface DataGridProps {
  columns: QueryColumn[];
  columnDetails?: ColumnInfo[];
  rows: CellValue[][];
  rowOffset?: number;
  pageKey?: number | string;
  defaultTableName?: string;
  allowFullExport?: boolean;
  editable?: boolean;
  isRowInserted?: (rowIndex: number) => boolean;
  isRowDeleted?: (rowIndex: number) => boolean;
  isCellEdited?: (rowIndex: number, colIndex: number) => boolean;
  onCellChange?: (rowIndex: number, colIndex: number, value: CellValue) => void;
  onRevertCell?: (rowIndex: number, colIndex: number) => void;
  onActiveCellChange?: (rowIndex: number, colIndex: number) => void;
  onCopyFormatted?: (
    columns: QueryColumn[],
    rows: CellValue[][],
    options: ExportOptions
  ) => Promise<void>;
  onCopyText?: (text: string) => Promise<void>;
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

const QUICK_EXPRESSIONS = [
  'NOW()',
  'CURRENT_TIMESTAMP',
  'CURDATE()',
  'UUID()',
  'DEFAULT',
  'NULL',
];

const ROW_HEIGHT = 24;
const ROW_NUM_WIDTH = 48;
const ROTATED_HEADER_WIDTH = 190;
const ROTATED_COL_WIDTH = 210;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

type EditorMode = 'text' | 'json' | 'expression' | 'hex';

export function cellDisplayText(cell: CellValue | undefined): string {
  if (!cell || cell.kind === 'null') {
    return 'NULL';
  }
  if (cell.kind === 'expression') {
    return cell.value;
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

function parseEditedValue(
  text: string,
  col: QueryColumn | undefined,
  previous: CellValue | undefined
): CellValue {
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
  if (
    col?.canonicalType === 'datetime' ||
    col?.canonicalType === 'date' ||
    col?.canonicalType === 'time'
  ) {
    return { kind: 'datetime', value: text };
  }
  if (col?.canonicalType === 'boolean') {
    return { kind: 'boolean', value: text };
  }
  if (previous?.kind === 'binary') {
    return {
      kind: 'binary',
      previewHex: text.toUpperCase(),
      byteLength: Math.floor(text.length / 2),
    };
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
  let skipCommitOnBlur = false;

  const [rotated, setRotated] = createSignal(false);
  const [sortCol, setSortCol] = createSignal<number | null>(null);
  const [sortDir, setSortDir] = createSignal<'ascending' | 'descending'>('ascending');
  const [colWidths, setColWidths] = createSignal<Record<number, number>>({});
  const [activeCell, setActiveCell] = createSignal<{ row: number; col: number } | null>(null);
  const [selectedRows, setSelectedRows] = createSignal<Set<number>>(new Set());
  const [editingCell, setEditingCell] = createSignal<{ row: number; col: number } | null>(null);
  const [editingText, setEditingText] = createSignal('');

  // Value editor / inspector state
  const [inspectorOpen, setInspectorOpen] = createSignal(false);
  const [inspectorExpanded, setInspectorExpanded] = createSignal(false);
  const [editorMode, setEditorMode] = createSignal<EditorMode>('text');
  const [wordWrap, setWordWrap] = createSignal(true);
  const [draftText, setDraftText] = createSignal('');
  const [draftDirty, setDraftDirty] = createSignal(false);

  // Header popover state
  const [hoveredHeader, setHoveredHeader] = createSignal<{
    colIdx: number;
    x: number;
    y: number;
  } | null>(null);

  // Right-click cell context menu & expression dialog
  const [contextMenu, setContextMenu] = createSignal<{
    row: number;
    col: number;
    x: number;
    y: number;
  } | null>(null);
  const [exprModalTarget, setExprModalTarget] = createSignal<{ row: number; col: number } | null>(
    null
  );
  const [exprInput, setExprInput] = createSignal('NOW()');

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

  const headerDetailForCol = (colIdx: number): ColumnInfo | undefined => {
    const col = props.columns[colIdx];
    if (!col || !props.columnDetails) return undefined;
    return props.columnDetails.find((d) => d.name === col.name);
  };

  const getColWidth = (idx: number): number => {
    const custom = colWidths()[idx];
    if (custom) {
      return custom;
    }
    const nameLen = props.columns[idx]?.name.length ?? 10;
    const typeLen = (headerDetailForCol(idx)?.nativeType ?? props.columns[idx]?.nativeType ?? '').length;
    return Math.min(Math.max((nameLen + typeLen * 0.75) * 8 + 42, 120), 280);
  };

  // Ordered row indices (client-side 3-state sort: ASC -> DESC -> unsorted)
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
      if (sortDir() === 'ascending') {
        setSortDir('descending');
        setStatusNotice(`Sorted by ${props.columns[colIdx]?.name ?? ''}, descending`);
      } else {
        setSortCol(null);
        setStatusNotice('Sort cleared');
      }
    } else {
      setSortCol(colIdx);
      setSortDir('ascending');
      setStatusNotice(`Sorted by ${props.columns[colIdx]?.name ?? ''}, ascending`);
    }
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

  // Re-measure when rows/columns change (e.g. page switch or refresh)
  createEffect(() => {
    void props.rows.length;
    void props.columns.length;
    rowVirtualizer.measure();
    colVirtualizer.measure();
  });

  // Reset scroll & stale editing state on page switch
  createEffect(() => {
    const _key = props.pageKey;
    if (_key !== undefined) {
      setEditingCell(null);
      setContextMenu(null);
      if (scrollRef) {
        scrollRef.scrollTop = 0;
      }
    }
  });

  // Global ESC & click-away listener for menus/modals
  onMount(() => {
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editingCell()) return; // handled by inline input
      if (contextMenu()) {
        setContextMenu(null);
        e.preventDefault();
      } else if (exprModalTarget()) {
        setExprModalTarget(null);
        e.preventDefault();
      } else if (exportOpen()) {
        setExportOpen(false);
        e.preventDefault();
      } else if (inspectorExpanded()) {
        setInspectorExpanded(false);
        e.preventDefault();
      } else if (hoveredHeader()) {
        setHoveredHeader(null);
      }
    };
    const onWinClick = () => {
      if (contextMenu()) setContextMenu(null);
    };
    window.addEventListener('keydown', onWinKey);
    window.addEventListener('click', onWinClick);
    onCleanup(() => {
      window.removeEventListener('keydown', onWinKey);
      window.removeEventListener('click', onWinClick);
    });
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

  const syncEditorDraftFromActive = (rowIdx: number, colIdx: number) => {
    const cell = props.rows[rowIdx]?.[colIdx];
    const col = props.columns[colIdx];
    if (cell?.kind === 'expression') {
      setEditorMode('expression');
      setDraftText(cell.value);
    } else if (cell?.kind === 'binary') {
      setEditorMode('hex');
      setDraftText(cell.previewHex);
    } else if (cell?.kind === 'json' || col?.canonicalType === 'json') {
      setEditorMode('json');
      if (cell && cell.kind !== 'null') {
        try {
          setDraftText(JSON.stringify(JSON.parse(cell.value), null, 2));
        } catch {
          setDraftText(cell.value);
        }
      } else {
        setDraftText('');
      }
    } else {
      setEditorMode('text');
      setDraftText(cell && cell.kind !== 'null' ? cell.value : '');
    }
    setDraftDirty(false);
  };

  const selectCell = (origRow: number, colIdx: number, toggleRow = false) => {
    setActiveCell({ row: origRow, col: colIdx });
    props.onActiveCellChange?.(origRow, colIdx);
    syncEditorDraftFromActive(origRow, colIdx);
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
      selectCell(origRow, colIdx);
      setInspectorOpen(true);
      return;
    }
    skipCommitOnBlur = false;
    const cell = props.rows[origRow]?.[colIdx];
    setEditingCell({ row: origRow, col: colIdx });
    setEditingText(cellEditableText(cell));
  };

  const cancelEdit = () => {
    skipCommitOnBlur = true;
    setEditingCell(null);
  };

  const commitEdit = () => {
    if (skipCommitOnBlur) {
      skipCommitOnBlur = false;
      return;
    }
    const target = editingCell();
    if (!target) {
      return;
    }
    const colDef = props.columns[target.col];
    const prev = props.rows[target.row]?.[target.col];
    const prevText = cellEditableText(prev);
    const nextText = editingText();
    setEditingCell(null);

    if (prev && prev.kind !== 'null' && prev.kind !== 'expression' && nextText === prevText) {
      return; // unchanged
    }
    if ((!prev || prev.kind === 'null') && nextText === '') {
      return; // kept NULL
    }

    const nextVal = parseEditedValue(nextText, colDef, prev);
    props.onCellChange?.(target.row, target.col, nextVal);
    syncEditorDraftFromActive(target.row, target.col);
  };

  const applyExpression = (rowIdx: number, colIdx: number, rawExpr: string) => {
    const trimmed = rawExpr.trim();
    if (!trimmed) return;
    if (trimmed.toUpperCase() === 'NULL') {
      props.onCellChange?.(rowIdx, colIdx, { kind: 'null' });
    } else {
      props.onCellChange?.(rowIdx, colIdx, { kind: 'expression', value: trimmed });
    }
    syncEditorDraftFromActive(rowIdx, colIdx);
  };

  const applyEditorDraft = () => {
    const act = activeCell();
    if (!act || !props.editable) return;
    const mode = editorMode();
    const text = draftText();
    if (mode === 'expression') {
      applyExpression(act.row, act.col, text);
    } else if (mode === 'hex') {
      props.onCellChange?.(act.row, act.col, {
        kind: 'binary',
        previewHex: text.replace(/\s+/g, '').toUpperCase(),
        byteLength: Math.floor(text.replace(/\s+/g, '').length / 2),
      });
    } else if (mode === 'json') {
      props.onCellChange?.(act.row, act.col, { kind: 'json', value: text });
    } else {
      const colDef = props.columns[act.col];
      const prev = props.rows[act.row]?.[act.col];
      props.onCellChange?.(act.row, act.col, parseEditedValue(text, colDef, prev));
    }
    setDraftDirty(false);
  };

  const jsonValidation = createMemo(() => {
    if (editorMode() !== 'json') return null;
    const text = draftText().trim();
    if (!text) return { ok: true, msg: 'Empty' };
    try {
      JSON.parse(text);
      return { ok: true, msg: 'Valid JSON' };
    } catch (err) {
      return { ok: false, msg: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  });

  const formatJson = (pretty: boolean) => {
    try {
      const parsed = JSON.parse(draftText());
      setDraftText(pretty ? JSON.stringify(parsed, null, 2) : JSON.stringify(parsed));
      setDraftDirty(true);
    } catch {
      // ignore invalid JSON
    }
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

  const copyPlainText = async (text: string, label = 'Copied to clipboard.') => {
    try {
      if (props.onCopyText) {
        await props.onCopyText(text);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setStatusNotice(label);
      setTimeout(() => setStatusNotice(''), 2000);
    } catch {
      setStatusNotice('Failed to copy to clipboard.');
      setTimeout(() => setStatusNotice(''), 2500);
    }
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

  const headerOffsetWidth = () => (rotated() ? ROTATED_HEADER_WIDTH : ROW_NUM_WIDTH);
  const totalWidth = () => headerOffsetWidth() + colVirtualizer.getTotalSize();
  const totalHeight = () => rowVirtualizer.getTotalSize();

  const onKeyDown = (e: KeyboardEvent) => {
    if (editingCell() || exportOpen() || exprModalTarget() || inspectorExpanded()) {
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target?.tagName === 'INPUT' ||
      target?.tagName === 'TEXTAREA' ||
      target?.tagName === 'SELECT'
    ) {
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void copySelection();
      return;
    }

    const rowOrder = orderedIndices();
    const numRows = rotated() ? props.columns.length : rowOrder.length;
    const numCols = rotated() ? rowOrder.length : props.columns.length;
    if (numRows === 0 || numCols === 0) {
      return;
    }

    const act = activeCell();
    const getVisualPos = () => {
      if (!act) {
        return { vRow: 0, vCol: 0 };
      }
      if (rotated()) {
        const vCol = Math.max(0, rowOrder.indexOf(act.row));
        return { vRow: Math.max(0, Math.min(act.col, numRows - 1)), vCol };
      }
      const vRow = Math.max(0, rowOrder.indexOf(act.row));
      return { vRow, vCol: Math.max(0, Math.min(act.col, numCols - 1)) };
    };

    const moveToVisual = (vRow: number, vCol: number) => {
      const r = Math.max(0, Math.min(vRow, numRows - 1));
      const c = Math.max(0, Math.min(vCol, numCols - 1));
      const origRow = rotated() ? (rowOrder[c] ?? c) : (rowOrder[r] ?? r);
      const origCol = rotated() ? r : c;
      selectCell(origRow, origCol);
      rowVirtualizer.scrollToIndex(r, { align: 'auto' });
      colVirtualizer.scrollToIndex(c, { align: 'auto' });
    };

    const { vRow, vCol } = getVisualPos();

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveToVisual(act ? vRow + 1 : 0, act ? vCol : 0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveToVisual(act ? vRow - 1 : 0, act ? vCol : 0);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      moveToVisual(act ? vRow : 0, act ? vCol + 1 : 0);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      moveToVisual(act ? vRow : 0, act ? vCol - 1 : 0);
    } else if (e.key === 'Tab' && act && target === scrollRef) {
      e.preventDefault();
      if (e.shiftKey) {
        if (vCol > 0) moveToVisual(vRow, vCol - 1);
        else if (vRow > 0) moveToVisual(vRow - 1, numCols - 1);
      } else {
        if (vCol < numCols - 1) moveToVisual(vRow, vCol + 1);
        else if (vRow < numRows - 1) moveToVisual(vRow + 1, 0);
      }
    } else if (e.key === 'Home') {
      e.preventDefault();
      moveToVisual(e.ctrlKey || e.metaKey ? 0 : vRow, 0);
    } else if (e.key === 'End') {
      e.preventDefault();
      moveToVisual(e.ctrlKey || e.metaKey ? numRows - 1 : vRow, numCols - 1);
    } else if ((e.key === 'Enter' || e.key === 'F2') && act && target === scrollRef) {
      e.preventDefault();
      beginEdit(act.row, act.col);
    } else if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      props.editable &&
      act &&
      target === scrollRef
    ) {
      e.preventDefault();
      props.onCellChange?.(act.row, act.col, { kind: 'null' });
      syncEditorDraftFromActive(act.row, act.col);
      setStatusNotice('Set cell to NULL (pending submit)');
      setTimeout(() => setStatusNotice(''), 2000);
    }
  };

  const renderValueEditorBody = () => (
    <>
      <div class="dg-inspector-tabs">
        <For each={['text', 'json', 'expression', 'hex'] as EditorMode[]}>
          {(m) => (
            <button
              type="button"
              class={`dg-tool-btn ${editorMode() === m ? 'active' : ''}`}
              onClick={() => setEditorMode(m)}
            >
              {m === 'expression' ? 'ƒ SQL Expr' : m.toUpperCase()}
            </button>
          )}
        </For>
      </div>

      <Show when={editorMode() === 'expression'}>
        <div class="dg-expr-chips">
          <For each={QUICK_EXPRESSIONS}>
            {(expr) => (
              <button
                type="button"
                class="dg-idx-badge"
                onClick={() => {
                  setDraftText(expr);
                  setDraftDirty(true);
                }}
              >
                {expr}
              </button>
            )}
          </For>
        </div>
      </Show>

      <Show when={editorMode() === 'json'}>
        <div class="dg-inspector-actions">
          <button type="button" class="dg-tool-btn" onClick={() => formatJson(true)}>
            Format JSON
          </button>
          <button type="button" class="dg-tool-btn" onClick={() => formatJson(false)}>
            Minify
          </button>
          <Show when={jsonValidation()}>
            {(v) => (
              <span class={`dg-meta ${v().ok ? 'dg-status-ok' : 'dg-status-err'}`}>
                {v().msg}
              </span>
            )}
          </Show>
        </div>
      </Show>

      <textarea
        class={wordWrap() ? '' : 'nowrap'}
        readOnly={!props.editable}
        value={draftText()}
        placeholder={
          editorMode() === 'expression'
            ? 'Enter raw SQL expression (e.g. NOW(), UUID(), col + 1)'
            : 'Enter value...'
        }
        onInput={(e) => {
          setDraftText(e.currentTarget.value);
          setDraftDirty(true);
        }}
      />

      <div class="dg-inspector-actions">
        <span class="dg-meta">{draftText().length} chars</span>
        <label class="inline-check" style={{ 'font-size': '11px' }}>
          <input
            type="checkbox"
            checked={wordWrap()}
            onChange={(e) => setWordWrap(e.currentTarget.checked)}
          />
          Wrap
        </label>
        <div class="dg-toolbar-spacer" />
        <button
          type="button"
          class="dg-tool-btn"
          onClick={() => void copyPlainText(draftText(), 'Copied value to clipboard.')}
        >
          Copy
        </button>
        <Show when={props.editable}>
          <button
            type="button"
            class="dg-tool-btn"
            onClick={() => {
              const act = activeCell();
              if (!act) return;
              props.onCellChange?.(act.row, act.col, { kind: 'null' });
              syncEditorDraftFromActive(act.row, act.col);
            }}
          >
            NULL
          </button>
          <Show when={props.onRevertCell && activeCell() && props.isCellEdited?.(activeCell()!.row, activeCell()!.col)}>
            <button
              type="button"
              class="dg-tool-btn"
              onClick={() => {
                const act = activeCell();
                if (!act) return;
                props.onRevertCell?.(act.row, act.col);
                queueMicrotask(() => syncEditorDraftFromActive(act.row, act.col));
              }}
            >
              Revert
            </button>
          </Show>
          <button
            type="button"
            class="dg-tool-btn primary"
            disabled={!draftDirty()}
            onClick={applyEditorDraft}
          >
            Apply
          </button>
        </Show>
      </div>
    </>
  );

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
            onClick={() => {
              const next = !inspectorOpen();
              setInspectorOpen(next);
              const act = activeCell();
              if (next && act) syncEditorDraftFromActive(act.row, act.col);
            }}
            title="Open Value Editor / Viewer"
          >
            Value Editor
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
          {statusNotice() ||
            ((props.rowOffset ?? 0) > 0 && props.rows.length > 0
              ? `Rows ${(props.rowOffset ?? 0) + 1}–${(props.rowOffset ?? 0) + props.rows.length} (${props.rows.length} rows × ${props.columns.length} cols)`
              : `${props.rows.length} rows × ${props.columns.length} cols`)}
        </span>
      </div>

      {/* Main Grid + Value Editor Drawer */}
      <div class="dg-grid-layout">
        <div
          ref={scrollRef}
          class="dg-grid-scroll"
          role="region"
          aria-label="Query results data grid"
          tabIndex={0}
          onScroll={() => {
            if (hoveredHeader()) setHoveredHeader(null);
            if (contextMenu()) setContextMenu(null);
          }}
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
                  const colInfo = () => (rotated() ? undefined : props.columns[vCol.index]);
                  const origRowIdx = () =>
                    rotated() ? (orderedIndices()[vCol.index] ?? vCol.index) : vCol.index;
                  const isSorted = () => !rotated() && sortCol() === vCol.index;

                  return (
                    <div
                      class="dg-grid-col-header"
                      style={{
                        left: `${headerOffsetWidth() + vCol.start}px`,
                        width: `${vCol.size}px`,
                      }}
                      aria-sort={isSorted() ? sortDir() : undefined}
                      onMouseEnter={(e) => {
                        if (rotated()) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        setHoveredHeader({
                          colIdx: vCol.index,
                          x: Math.min(rect.left, window.innerWidth - 280),
                          y: rect.bottom + 4,
                        });
                      }}
                      onMouseLeave={() => {
                        if (hoveredHeader()?.colIdx === vCol.index) {
                          setHoveredHeader(null);
                        }
                      }}
                    >
                      <Show
                        when={!rotated()}
                        fallback={
                          <span class="dg-sort-btn" style={{ cursor: 'default' }}>
                            Row {(props.rowOffset ?? 0) + origRowIdx() + 1}
                          </span>
                        }
                      >
                        <button
                          type="button"
                          class="dg-sort-btn"
                          aria-description="Sortable"
                          onClick={() => handleSort(vCol.index)}
                        >
                          <span class="dg-sort-col-label">
                            <span class="dg-sort-col-name">{colInfo()?.name}</span>
                            <span class="dg-col-type">
                              {headerDetailForCol(vCol.index)?.nativeType ?? colInfo()?.nativeType}
                            </span>
                          </span>
                          <Show
                            when={isSorted()}
                            fallback={
                              <span class="dg-sort-hint" aria-hidden="true">
                                ⇅
                              </span>
                            }
                          >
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

            {/* Virtualized body rows — ALL lookups are reactive functions! */}
            <For each={rowVirtualizer.getVirtualItems()}>
              {(vRow) => {
                const origRowForNormal = () =>
                  rotated() ? -1 : (orderedIndices()[vRow.index] ?? vRow.index);
                const colInfoForRot = () => (rotated() ? props.columns[vRow.index] : undefined);

                return (
                  <div
                    class="dg-grid-row"
                    style={{
                      top: `${vRow.start + 28}px`,
                      width: `${totalWidth()}px`,
                    }}
                  >
                    <div
                      class={`dg-grid-row-num ${rotated() ? 'rotated-col' : ''}`}
                      onClick={(e) => {
                        if (!rotated()) {
                          selectCell(origRowForNormal(), 0, e.ctrlKey || e.metaKey);
                        }
                      }}
                    >
                      <Show
                        when={rotated()}
                        fallback={(props.rowOffset ?? 0) + origRowForNormal() + 1}
                      >
                        <span>{colInfoForRot()?.name}</span>
                      </Show>
                    </div>

                    <For each={colVirtualizer.getVirtualItems()}>
                      {(vCol) => {
                        const rowIdx = () =>
                          rotated()
                            ? (orderedIndices()[vCol.index] ?? vCol.index)
                            : origRowForNormal();
                        const colIdx = () => (rotated() ? vRow.index : vCol.index);
                        const colDef = () => props.columns[colIdx()];
                        const cell = () => props.rows[rowIdx()]?.[colIdx()];

                        const isActive = () =>
                          activeCell()?.row === rowIdx() && activeCell()?.col === colIdx();
                        const isSelected = () => selectedRows().has(rowIdx());
                        const isEditing = () =>
                          editingCell()?.row === rowIdx() && editingCell()?.col === colIdx();

                        const cellClasses = () => {
                          const c = cell();
                          const cls = ['dg-grid-cell'];
                          if (!c || c.kind === 'null') cls.push('null');
                          if (c?.kind === 'expression') cls.push('expr');
                          if (c?.kind === 'binary') cls.push('binary');
                          if (isNumericCell(colDef()) && c && c.kind !== 'null' && c.kind !== 'expression') {
                            cls.push('number');
                          }
                          if (isSelected()) cls.push('selected');
                          if (isActive()) cls.push('active');
                          if (props.isRowDeleted?.(rowIdx())) cls.push('deleted');
                          else if (props.isRowInserted?.(rowIdx())) cls.push('inserted');
                          else if (props.isCellEdited?.(rowIdx(), colIdx())) cls.push('edited');
                          return cls.join(' ');
                        };

                        return (
                          <div
                            class={cellClasses()}
                            style={{
                              left: `${headerOffsetWidth() + vCol.start}px`,
                              width: `${vCol.size}px`,
                            }}
                            title={cellDisplayText(cell())}
                            onClick={(e) => selectCell(rowIdx(), colIdx(), e.ctrlKey || e.metaKey)}
                            onDblClick={() => beginEdit(rowIdx(), colIdx())}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              selectCell(rowIdx(), colIdx());
                              setContextMenu({
                                row: rowIdx(),
                                col: colIdx(),
                                x: Math.min(e.clientX, window.innerWidth - 225),
                                y: Math.min(e.clientY, window.innerHeight - 220),
                              });
                            }}
                          >
                            <Show
                              when={!isEditing()}
                              fallback={
                                <input
                                  ref={(el) =>
                                    queueMicrotask(() => {
                                      el.focus();
                                      el.select();
                                    })
                                  }
                                  type="text"
                                  class="dg-cell-editor"
                                  value={editingText()}
                                  onInput={(e) => setEditingText(e.currentTarget.value)}
                                  onBlur={commitEdit}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      commitEdit();
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      cancelEdit();
                                    }
                                  }}
                                />
                              }
                            >
                              <Show when={cell()?.kind === 'expression'}>
                                <span class="dg-expr-badge">ƒ</span>
                              </Show>
                              {cellDisplayText(cell())}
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

        {/* Docked Value Editor Drawer */}
        <Show when={inspectorOpen() && !inspectorExpanded()}>
          <aside class="dg-inspector" aria-label="Cell value editor">
            <div class="dg-inspector-header">
              <span>{activeColumn()?.name ?? 'Value Editor'}</span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  class="dg-tool-btn"
                  title="Expand to large modal editor"
                  onClick={() => setInspectorExpanded(true)}
                >
                  ⤢
                </button>
                <button
                  type="button"
                  class="dg-tool-btn"
                  onClick={() => setInspectorOpen(false)}
                >
                  ×
                </button>
              </div>
            </div>
            <Show
              when={activeCell()}
              fallback={<span class="dg-meta">Select a cell to view or edit its value.</span>}
            >
              <span class="dg-meta">
                {activeColumn()?.nativeType ?? 'unknown'} · {activeCellValue()?.kind ?? 'null'}
              </span>
              {renderValueEditorBody()}
            </Show>
          </aside>
        </Show>
      </div>

      {/* Expanded Value Editor Modal */}
      <Show when={inspectorExpanded()}>
        <div
          class="dg-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setInspectorExpanded(false);
          }}
        >
          <div class="dg-inspector-expanded dg-inspector">
            <div class="dg-inspector-header">
              <span>
                {activeColumn()?.name ?? 'Value Editor'} ({activeColumn()?.nativeType ?? 'unknown'})
              </span>
              <button
                type="button"
                class="dg-tool-btn"
                onClick={() => setInspectorExpanded(false)}
              >
                Dock / Close (Esc)
              </button>
            </div>
            {renderValueEditorBody()}
          </div>
        </div>
      </Show>

      {/* Column Header Hover Popover */}
      <Show when={hoveredHeader()}>
        {(h) => {
          const col = () => props.columns[h().colIdx];
          const detail = () => headerDetailForCol(h().colIdx);
          return (
            <div
              class="dg-col-popover"
              style={{ left: `${h().x}px`, top: `${h().y}px` }}
            >
              <div class="dg-col-popover-title">
                <span>{col()?.name}</span>
                <code>{detail()?.nativeType ?? col()?.nativeType}</code>
              </div>
              <Show when={detail()}>
                {(d) => (
                  <>
                    <div class="dg-col-popover-row">
                      <span>Nullable:</span>
                      <strong>{d().nullable ? 'YES (NULL)' : 'NO (NOT NULL)'}</strong>
                    </div>
                    <Show when={d().isPrimaryKey || d().isAutoIncrement}>
                      <div class="dg-col-popover-row">
                        <span>Flags:</span>
                        <strong>
                          {[
                            d().isPrimaryKey ? 'PRIMARY KEY' : '',
                            d().isAutoIncrement ? 'AUTO_INCREMENT' : '',
                          ]
                            .filter(Boolean)
                            .join(', ')}
                        </strong>
                      </div>
                    </Show>
                    <Show when={d().defaultValue !== null}>
                      <div class="dg-col-popover-row">
                        <span>Default:</span>
                        <strong>{d().defaultValue}</strong>
                      </div>
                    </Show>
                    <Show when={d().indexes.length > 0}>
                      <div class="dg-col-popover-row">
                        <span>Indexes:</span>
                        <strong>
                          {d()
                            .indexes.map((i) =>
                              i.totalColumnsInIndex > 1
                                ? `${i.indexName} (${i.seqInIndex}/${i.totalColumnsInIndex})`
                                : i.indexName
                            )
                            .join(', ')}
                        </strong>
                      </div>
                    </Show>
                    <Show when={d().comment}>
                      <div class="dg-col-popover-row">
                        <span>Comment:</span>
                        <strong>{d().comment}</strong>
                      </div>
                    </Show>
                  </>
                )}
              </Show>
              <div class="dg-col-popover-row" style={{ 'margin-top': '2px' }}>
                <span>Click header to sort (ASC → DESC → off)</span>
              </div>
            </div>
          );
        }}
      </Show>

      {/* Right-Click Cell Context Menu */}
      <Show when={contextMenu()}>
        {(menu) => (
          <div
            class="dg-context-menu"
            style={{ left: `${menu().x}px`, top: `${menu().y}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              class="dg-context-item"
              onClick={() => {
                selectCell(menu().row, menu().col);
                setInspectorOpen(true);
                setContextMenu(null);
              }}
            >
              Open Value Editor
            </button>
            <button
              type="button"
              class="dg-context-item"
              onClick={() => {
                const cell = props.rows[menu().row]?.[menu().col];
                void copyPlainText(cellEditableText(cell), 'Copied cell value.');
                setContextMenu(null);
              }}
            >
              Copy Cell Value
            </button>
            <button
              type="button"
              class="dg-context-item"
              onClick={() => {
                void copySelection();
                setContextMenu(null);
              }}
            >
              Copy Row(s) ({copyFormat().toUpperCase()})
            </button>

            <Show when={props.editable}>
              <div class="dg-context-sep" />
              <button
                type="button"
                class="dg-context-item"
                onClick={() => {
                  props.onCellChange?.(menu().row, menu().col, { kind: 'null' });
                  syncEditorDraftFromActive(menu().row, menu().col);
                  setContextMenu(null);
                }}
              >
                Set NULL
              </button>
              <button
                type="button"
                class="dg-context-item"
                onClick={() => {
                  applyExpression(menu().row, menu().col, 'NOW()');
                  setContextMenu(null);
                }}
              >
                <span>Set Expression: NOW()</span>
                <span class="dg-expr-badge">ƒ</span>
              </button>
              <button
                type="button"
                class="dg-context-item"
                onClick={() => {
                  applyExpression(menu().row, menu().col, 'CURRENT_TIMESTAMP');
                  setContextMenu(null);
                }}
              >
                <span>Set Expression: CURRENT_TIMESTAMP</span>
                <span class="dg-expr-badge">ƒ</span>
              </button>
              <button
                type="button"
                class="dg-context-item"
                onClick={() => {
                  applyExpression(menu().row, menu().col, 'UUID()');
                  setContextMenu(null);
                }}
              >
                <span>Set Expression: UUID()</span>
                <span class="dg-expr-badge">ƒ</span>
              </button>
              <button
                type="button"
                class="dg-context-item"
                onClick={() => {
                  setExprInput('NOW()');
                  setExprModalTarget({ row: menu().row, col: menu().col });
                  setContextMenu(null);
                }}
              >
                <span>Set Custom SQL Expression...</span>
                <span class="dg-expr-badge">ƒ</span>
              </button>
              <Show when={props.onRevertCell && props.isCellEdited?.(menu().row, menu().col)}>
                <div class="dg-context-sep" />
                <button
                  type="button"
                  class="dg-context-item"
                  onClick={() => {
                    props.onRevertCell?.(menu().row, menu().col);
                    setContextMenu(null);
                  }}
                >
                  Revert Cell
                </button>
              </Show>
            </Show>
          </div>
        )}
      </Show>

      {/* Custom SQL Expression Modal */}
      <Show when={exprModalTarget()}>
        {(target) => (
          <div
            class="dg-modal-backdrop"
            role="dialog"
            aria-modal="true"
            onClick={(e) => {
              if (e.target === e.currentTarget) setExprModalTarget(null);
            }}
          >
            <div class="dg-modal">
              <h2>Set SQL Expression — {props.columns[target().col]?.name}</h2>
              <div class="dg-expr-chips">
                <For each={QUICK_EXPRESSIONS}>
                  {(expr) => (
                    <button
                      type="button"
                      class="dg-idx-badge"
                      onClick={() => setExprInput(expr)}
                    >
                      {expr}
                    </button>
                  )}
                </For>
              </div>
              <form
                class="panel-body"
                onSubmit={(e) => {
                  e.preventDefault();
                  applyExpression(target().row, target().col, exprInput());
                  setExprModalTarget(null);
                }}
              >
                <input
                  ref={(el) => queueMicrotask(() => el.focus())}
                  type="text"
                  value={exprInput()}
                  placeholder="e.g. NOW(), UUID(), col + 1, NULL"
                  onInput={(e) => setExprInput(e.currentTarget.value)}
                />
                <div class="dialog-footer">
                  <button
                    type="button"
                    class="btn btn-secondary"
                    onClick={() => setExprModalTarget(null)}
                  >
                    Cancel
                  </button>
                  <button type="submit" class="btn btn-primary">
                    Apply Expression
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </Show>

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

            <Show
              when={
                exportFormat() !== 'sql_insert' &&
                exportFormat() !== 'json' &&
                exportFormat() !== 'ndjson'
              }
            >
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
                <Show
                  when={
                    exportFormat() !== 'xlsx' &&
                    exportScope() !== 'all' &&
                    props.onCopyFormatted
                  }
                >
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
