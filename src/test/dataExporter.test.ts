import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { CellValue, QueryColumn } from '../../shared/models.js';
import {
  defaultExportOptions,
  exportToFile,
  formatRowsToString,
} from '../core/dataExporter.js';
import { MySqlDialect } from '../drivers/mysql/mysqlDialect.js';

const dialect = new MySqlDialect();

const sampleColumns: QueryColumn[] = [
  { name: 'id', nativeType: 'bigint', canonicalType: 'bigint' },
  { name: 'name', nativeType: 'varchar', canonicalType: 'string' },
  { name: 'amount', nativeType: 'decimal', canonicalType: 'decimal' },
  { name: 'active', nativeType: 'tinyint', canonicalType: 'boolean' },
];

const sampleRows: CellValue[][] = [
  [
    { kind: 'bigint', value: '9007199254740993123' },
    { kind: 'text', value: 'Alice, "A"\nInc' },
    { kind: 'decimal', value: '12.50' },
    { kind: 'boolean', value: 'true' },
  ],
  [
    { kind: 'bigint', value: '42' },
    { kind: 'null' },
    { kind: 'decimal', value: '0.00' },
    { kind: 'boolean', value: 'false' },
  ],
];

describe('dataExporter', () => {
  it('formats CSV with RFC 4180 quoting and optional UTF-8 BOM', () => {
    const out = formatRowsToString(
      sampleColumns,
      sampleRows,
      { ...defaultExportOptions('csv'), utf8Bom: true, nullText: 'NULL' },
      dialect
    );
    expect(out.startsWith('\uFEFF')).toBe(true);
    expect(out).toContain('"Alice, ""A""\nInc"');
    expect(out).toContain('42,NULL,0.00,false');
  });

  it('formats TSV cleanly', () => {
    const out = formatRowsToString(
      sampleColumns,
      sampleRows,
      defaultExportOptions('tsv'),
      dialect
    );
    expect(out.split('\n')[0]).toBe('id\tname\tamount\tactive');
    expect(out).toContain('42\t\t0.00\tfalse');
  });

  it('formats batched SQL INSERT and INSERT IGNORE statements', () => {
    const out = formatRowsToString(
      sampleColumns,
      sampleRows,
      {
        ...defaultExportOptions('sql_insert', 'app.users'),
        batchSize: 2,
        insertIgnore: true,
      },
      dialect
    );
    expect(out).toContain('INSERT IGNORE INTO `app`.`users` (`id`, `name`, `amount`, `active`) VALUES');
    expect(out).toContain('9007199254740993123');
    expect(out).toContain('NULL');
  });

  it('formats JSON, NDJSON, Markdown, and HTML', () => {
    const json = JSON.parse(
      formatRowsToString(sampleColumns, sampleRows, defaultExportOptions('json'), dialect)
    ) as Array<Record<string, unknown>>;
    expect(json[0].id).toBe('9007199254740993123');
    expect(json[1].name).toBeNull();

    const ndjson = formatRowsToString(
      sampleColumns,
      sampleRows,
      defaultExportOptions('ndjson'),
      dialect
    );
    expect(ndjson.split('\n')).toHaveLength(2);

    const md = formatRowsToString(
      sampleColumns,
      sampleRows,
      defaultExportOptions('markdown'),
      dialect
    );
    expect(md).toContain('| id | name | amount | active |');
    expect(md).toContain('<br>');

    const html = formatRowsToString(
      sampleColumns,
      sampleRows,
      defaultExportOptions('html'),
      dialect
    );
    expect(html).toContain('<table>');
    expect(html).toContain('<th>id</th>');
    expect(html).toContain('<td>42</td>');
  });

  it('exports valid Excel .xlsx files while preserving >15-digit BIGINT strings', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'datagrid-xlsx-'));
    try {
      const filePath = path.join(dir, 'test.xlsx');
      const res = await exportToFile(
        filePath,
        sampleColumns,
        sampleRows,
        defaultExportOptions('xlsx', 'users'),
        dialect
      );
      expect(res.rowCount).toBe(2);

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(filePath);
      const sheet = wb.getWorksheet('users');
      expect(sheet).toBeDefined();
      expect(sheet?.getRow(1).getCell(1).value).toBe('id');
      expect(sheet?.getRow(2).getCell(1).value).toBe('9007199254740993123');
      expect(sheet?.getRow(3).getCell(1).value).toBe(42);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
