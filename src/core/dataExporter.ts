import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import type {
  CellValue,
  ExportFormat,
  ExportOptions,
  QueryColumn,
} from '../../shared/models.js';
import type { ISqlDialect } from '../drivers/types.js';

export function defaultExportOptions(
  format: ExportFormat = 'csv',
  tableName = 'table_name'
): ExportOptions {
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

export function cellToPlainString(cell: CellValue | undefined, nullText = ''): string {
  if (!cell || cell.kind === 'null') {
    return nullText;
  }
  if (cell.kind === 'binary') {
    return `0x${cell.previewHex}`;
  }
  return cell.value;
}

function cellToJsonValue(cell: CellValue | undefined): unknown {
  if (!cell || cell.kind === 'null') {
    return null;
  }
  if (cell.kind === 'binary') {
    return `0x${cell.previewHex}`;
  }
  if (cell.kind === 'boolean') {
    return cell.value === 'true' || cell.value === '1';
  }
  if (cell.kind === 'number') {
    const n = Number(cell.value);
    return Number.isFinite(n) ? n : cell.value;
  }
  if (cell.kind === 'json') {
    try {
      return JSON.parse(cell.value);
    } catch {
      return cell.value;
    }
  }
  // Keep bigint and decimal as exact strings in JSON to avoid float precision loss
  return cell.value;
}

function cellToExcelValue(cell: CellValue | undefined): string | number | boolean | null {
  if (!cell || cell.kind === 'null') {
    return null;
  }
  if (cell.kind === 'binary') {
    return `0x${cell.previewHex}`;
  }
  if (cell.kind === 'boolean') {
    return cell.value === 'true' || cell.value === '1';
  }
  if (cell.kind === 'number') {
    const n = Number(cell.value);
    return Number.isFinite(n) ? n : cell.value;
  }
  if (cell.kind === 'bigint') {
    // Excel loses precision past 15 significant digits
    const digits = cell.value.replace(/^-/, '');
    if (digits.length <= 15) {
      const n = Number(cell.value);
      return Number.isSafeInteger(n) ? n : cell.value;
    }
    return cell.value;
  }
  return cell.value;
}

function escapeDelimited(value: string, delimiter: string): string {
  const needsQuote =
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r');
  if (!needsQuote) {
    return value;
  }
  return `"${value.replace(/"/g, '""')}"`;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function quoteTableRef(tableName: string, dialect: ISqlDialect): string {
  const parts = tableName
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return dialect.quoteIdentifier('table_name');
  }
  return parts.map((p) => dialect.quoteIdentifier(p)).join('.');
}

function formatSqlInsertBatch(
  columns: QueryColumn[],
  rows: CellValue[][],
  options: ExportOptions,
  dialect: ISqlDialect
): string {
  if (rows.length === 0) {
    return '';
  }
  const verb = options.insertIgnore ? 'INSERT IGNORE INTO' : 'INSERT INTO';
  const target = quoteTableRef(options.tableName, dialect);
  const colList = columns.map((c) => dialect.quoteIdentifier(c.name)).join(', ');
  const batchSize = Math.max(1, options.batchSize || 1);

  const statements: string[] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const tuples = chunk.map((row) => {
      const vals = columns.map((_, idx) => dialect.formatLiteral(row[idx] ?? { kind: 'null' }));
      return `(${vals.join(', ')})`;
    });
    if (tuples.length === 1) {
      statements.push(`${verb} ${target} (${colList}) VALUES ${tuples[0]};`);
    } else {
      statements.push(`${verb} ${target} (${colList}) VALUES\n  ${tuples.join(',\n  ')};`);
    }
  }
  return statements.join('\n');
}

export function formatRowsToString(
  columns: QueryColumn[],
  rows: CellValue[][],
  options: ExportOptions,
  dialect: ISqlDialect
): string {
  const format = options.format;

  if (format === 'csv' || format === 'tsv') {
    const delimiter = format === 'tsv' ? '\t' : options.delimiter || ',';
    const lines: string[] = [];
    if (options.includeHeaders) {
      lines.push(columns.map((c) => escapeDelimited(c.name, delimiter)).join(delimiter));
    }
    for (const row of rows) {
      lines.push(
        columns
          .map((_, idx) => escapeDelimited(cellToPlainString(row[idx], options.nullText), delimiter))
          .join(delimiter)
      );
    }
    const content = lines.join('\n');
    return format === 'csv' && options.utf8Bom ? `\uFEFF${content}` : content;
  }

  if (format === 'sql_insert') {
    return formatSqlInsertBatch(columns, rows, options, dialect);
  }

  if (format === 'json') {
    const objects = rows.map((row) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i++) {
        obj[columns[i].name] = cellToJsonValue(row[i]);
      }
      return obj;
    });
    return options.prettyJson ? JSON.stringify(objects, null, 2) : JSON.stringify(objects);
  }

  if (format === 'ndjson') {
    return rows
      .map((row) => {
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < columns.length; i++) {
          obj[columns[i].name] = cellToJsonValue(row[i]);
        }
        return JSON.stringify(obj);
      })
      .join('\n');
  }

  if (format === 'markdown') {
    const lines: string[] = [];
    if (options.includeHeaders) {
      lines.push(`| ${columns.map((c) => escapeMarkdownCell(c.name)).join(' | ')} |`);
      lines.push(`| ${columns.map(() => '---').join(' | ')} |`);
    }
    for (const row of rows) {
      lines.push(
        `| ${columns
          .map((_, idx) => escapeMarkdownCell(cellToPlainString(row[idx], options.nullText)))
          .join(' | ')} |`
      );
    }
    return lines.join('\n');
  }

  if (format === 'html') {
    const parts: string[] = ['<table>'];
    if (options.includeHeaders) {
      parts.push('  <thead>');
      parts.push(`    <tr>${columns.map((c) => `<th>${escapeHtml(c.name)}</th>`).join('')}</tr>`);
      parts.push('  </thead>');
    }
    parts.push('  <tbody>');
    for (const row of rows) {
      parts.push(
        `    <tr>${columns
          .map((_, idx) => `<td>${escapeHtml(cellToPlainString(row[idx], options.nullText))}</td>`)
          .join('')}</tr>`
      );
    }
    parts.push('  </tbody>');
    parts.push('</table>');
    return parts.join('\n');
  }

  throw new Error(`Format "${format}" cannot be serialized as plain text.`);
}

export async function exportStreamToFile(
  filePath: string,
  columns: QueryColumn[],
  rowBatches: AsyncIterable<CellValue[][]>,
  options: ExportOptions,
  dialect: ISqlDialect
): Promise<{ rowCount: number }> {
  if (options.format === 'xlsx') {
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
      filename: filePath,
      useStyles: true,
    });
    const sheetName = (options.tableName || 'Results').slice(0, 31).replace(/[\\/?*[\]:]/g, '_');
    const sheet = workbook.addWorksheet(sheetName || 'Results');

    sheet.columns = columns.map((c) => ({
      header: options.includeHeaders ? c.name : undefined,
      key: c.name,
      width: Math.min(Math.max(c.name.length + 4, 12), 48),
    }));

    if (options.includeHeaders) {
      const headerRow = sheet.getRow(1);
      headerRow.font = { bold: true };
      headerRow.commit();
    }

    let rowCount = 0;
    for await (const batch of rowBatches) {
      for (const row of batch) {
        const excelValues = columns.map((_, idx) => cellToExcelValue(row[idx]));
        sheet.addRow(excelValues).commit();
        rowCount++;
      }
    }

    sheet.commit();
    await workbook.commit();
    return { rowCount };
  }

  const stream = createWriteStream(filePath, { encoding: 'utf8' });
  let streamError: Error | undefined;
  stream.on('error', (err) => {
    streamError = err instanceof Error ? err : new Error(String(err));
  });
  const writeChunk = (text: string) =>
    new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      const onError = (err: Error) => reject(err);
      stream.once('error', onError);
      const ok = stream.write(text, (err) => {
        stream.off('error', onError);
        if (err) reject(err);
      });
      if (ok) {
        stream.off('error', onError);
        resolve();
      } else {
        stream.once('drain', () => {
          stream.off('error', onError);
          if (streamError) reject(streamError);
          else resolve();
        });
      }
    });

  let rowCount = 0;
  let bodyError: unknown;
  try {
    const fmt = options.format;
    if (fmt === 'csv' && options.utf8Bom) {
      await writeChunk('\uFEFF');
    }

    if (fmt === 'csv' || fmt === 'tsv') {
      const delimiter = fmt === 'tsv' ? '\t' : options.delimiter || ',';
      if (options.includeHeaders) {
        await writeChunk(
          `${columns.map((c) => escapeDelimited(c.name, delimiter)).join(delimiter)}\n`
        );
      }
      for await (const batch of rowBatches) {
        const lines = batch.map((row) =>
          columns
            .map((_, idx) =>
              escapeDelimited(cellToPlainString(row[idx], options.nullText), delimiter)
            )
            .join(delimiter)
        );
        if (lines.length > 0) {
          await writeChunk(`${lines.join('\n')}\n`);
          rowCount += batch.length;
        }
      }
    } else if (fmt === 'sql_insert') {
      for await (const batch of rowBatches) {
        if (batch.length > 0) {
          const text = formatSqlInsertBatch(columns, batch, options, dialect);
          if (text) {
            await writeChunk(`${text}\n`);
          }
          rowCount += batch.length;
        }
      }
    } else if (fmt === 'json') {
      await writeChunk('[\n');
      let first = true;
      for await (const batch of rowBatches) {
        for (const row of batch) {
          const obj: Record<string, unknown> = {};
          for (let i = 0; i < columns.length; i++) {
            obj[columns[i].name] = cellToJsonValue(row[i]);
          }
          const prefix = first ? '' : ',\n';
          first = false;
          const serialized = options.prettyJson
            ? JSON.stringify(obj, null, 2)
                .split('\n')
                .map((l) => `  ${l}`)
                .join('\n')
            : JSON.stringify(obj);
          await writeChunk(`${prefix}${serialized}`);
          rowCount++;
        }
      }
      await writeChunk('\n]\n');
    } else if (fmt === 'ndjson') {
      for await (const batch of rowBatches) {
        const lines = batch.map((row) => {
          const obj: Record<string, unknown> = {};
          for (let i = 0; i < columns.length; i++) {
            obj[columns[i].name] = cellToJsonValue(row[i]);
          }
          return JSON.stringify(obj);
        });
        if (lines.length > 0) {
          await writeChunk(`${lines.join('\n')}\n`);
          rowCount += batch.length;
        }
      }
    } else if (fmt === 'markdown') {
      if (options.includeHeaders) {
        await writeChunk(`| ${columns.map((c) => escapeMarkdownCell(c.name)).join(' | ')} |\n`);
        await writeChunk(`| ${columns.map(() => '---').join(' | ')} |\n`);
      }
      for await (const batch of rowBatches) {
        const lines = batch.map(
          (row) =>
            `| ${columns
              .map((_, idx) => escapeMarkdownCell(cellToPlainString(row[idx], options.nullText)))
              .join(' | ')} |`
        );
        if (lines.length > 0) {
          await writeChunk(`${lines.join('\n')}\n`);
          rowCount += batch.length;
        }
      }
    } else if (fmt === 'html') {
      await writeChunk('<table>\n');
      if (options.includeHeaders) {
        await writeChunk('  <thead>\n');
        await writeChunk(
          `    <tr>${columns.map((c) => `<th>${escapeHtml(c.name)}</th>`).join('')}</tr>\n`
        );
        await writeChunk('  </thead>\n');
      }
      await writeChunk('  <tbody>\n');
      for await (const batch of rowBatches) {
        const lines = batch.map(
          (row) =>
            `    <tr>${columns
              .map(
                (_, idx) => `<td>${escapeHtml(cellToPlainString(row[idx], options.nullText))}</td>`
              )
              .join('')}</tr>`
        );
        if (lines.length > 0) {
          await writeChunk(`${lines.join('\n')}\n`);
          rowCount += batch.length;
        }
      }
      await writeChunk('  </tbody>\n</table>\n');
    }
  } catch (err) {
    bodyError = err;
    throw err;
  } finally {
    if (bodyError) {
      stream.destroy();
    } else {
      await new Promise<void>((resolve, reject) => {
        if (streamError) {
          stream.destroy();
          reject(streamError);
          return;
        }
        stream.end((err?: Error | null) => {
          if (err || streamError) {
            reject(err ?? streamError);
          } else {
            resolve();
          }
        });
      });
    }
  }

  return { rowCount };
}

export async function exportToFile(
  filePath: string,
  columns: QueryColumn[],
  rows: CellValue[][],
  options: ExportOptions,
  dialect: ISqlDialect
): Promise<{ rowCount: number }> {
  if (options.format === 'xlsx') {
    async function* singleBatch(): AsyncGenerator<CellValue[][]> {
      yield rows;
    }
    return exportStreamToFile(filePath, columns, singleBatch(), options, dialect);
  }
  const content = formatRowsToString(columns, rows, options, dialect);
  await writeFile(filePath, content, 'utf8');
  return { rowCount: rows.length };
}
