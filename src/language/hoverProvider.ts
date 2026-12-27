import * as vscode from 'vscode';
import type { ConsoleManager } from '../core/consoleManager.js';
import type { MetadataCache } from '../core/metadataCache.js';
import { extractTableAliases } from './sqlAnalyzer.js';

export class SqlHoverProvider implements vscode.HoverProvider {
  constructor(
    private readonly consoleManager: ConsoleManager,
    private readonly metadataCache: MetadataCache
  ) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Hover | undefined> {
    const binding = this.consoleManager.resolveBinding(document.uri.toString());
    if (!binding || !binding.database) {
      return undefined;
    }

    const range = document.getWordRangeAtPosition(position, /[A-Za-z0-9_$]+/);
    if (!range) {
      return undefined;
    }
    const word = document.getText(range);
    const wordLower = word.toLowerCase();

    // Check table match first
    const tables = await this.metadataCache.getTables(binding.connectionId, binding.database);
    const table = tables.find((t) => t.name.toLowerCase() === wordLower);
    if (table) {
      const md = new vscode.MarkdownString();
      md.appendMarkdown(`**Table** \`${binding.database}.${table.name}\`\n\n`);
      if (table.engine) md.appendMarkdown(`- Engine: \`${table.engine}\`\n`);
      if (table.rowCountEstimate !== undefined) {
        md.appendMarkdown(`- Est. rows: \`${table.rowCountEstimate.toLocaleString()}\`\n`);
      }
      if (table.comment) md.appendMarkdown(`\n_${table.comment}_\n`);
      return new vscode.Hover(md, range);
    }

    // Check column match inside referenced tables
    const aliases = extractTableAliases(document.getText());
    for (const ref of aliases) {
      const db = ref.database ?? binding.database;
      const details = await this.metadataCache.getTableDetails(binding.connectionId, db, ref.table);
      const col = details?.columns.find((c) => c.name.toLowerCase() === wordLower);
      if (col && details) {
        const md = new vscode.MarkdownString();
        md.appendMarkdown(
          `**Column** \`${details.table}.${col.name}\` \`${col.nativeType}\` ${col.nullable ? 'NULL' : 'NOT NULL'}\n\n`
        );
        if (col.defaultValue !== null) {
          md.appendMarkdown(`- Default: \`${col.defaultValue}\`\n`);
        }
        if (col.indexes.length > 0) {
          const list = col.indexes
            .map((i) => `\`${i.indexName}\` (${i.seqInIndex}/${i.totalColumnsInIndex})`)
            .join(', ');
          md.appendMarkdown(`- Indexes: ${list}\n`);
        }
        if (col.comment) md.appendMarkdown(`\n_${col.comment}_\n`);
        return new vscode.Hover(md, range);
      }
    }

    return undefined;
  }
}
