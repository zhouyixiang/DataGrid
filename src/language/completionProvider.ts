import * as vscode from 'vscode';
import type { ConsoleManager } from '../core/consoleManager.js';
import type { MetadataCache } from '../core/metadataCache.js';
import {
  analyzeCursorContext,
  MYSQL_FUNCTIONS,
  MYSQL_KEYWORDS,
} from './sqlAnalyzer.js';

export class SqlCompletionProvider implements vscode.CompletionItemProvider {
  constructor(
    private readonly consoleManager: ConsoleManager,
    private readonly metadataCache: MetadataCache
  ) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.CompletionItem[]> {
    const binding = this.consoleManager.resolveBinding(document.uri.toString());
    if (!binding) {
      return this.keywordItems();
    }

    const sql = document.getText();
    const offset = document.offsetAt(position);
    const ctx = analyzeCursorContext(sql, offset);
    const items: vscode.CompletionItem[] = [];

    if (ctx.kind === 'qualifier') {
      const qualLower = ctx.qualifier.toLowerCase();
      // Match alias or table name in scope
      const matchedAlias = ctx.aliases.find(
        (a) => a.alias.toLowerCase() === qualLower || a.table.toLowerCase() === qualLower
      );
      if (matchedAlias) {
        const db = matchedAlias.database ?? binding.database;
        if (db) {
          const details = await this.metadataCache.getTableDetails(
            binding.connectionId,
            db,
            matchedAlias.table
          );
          if (details) {
            for (const col of details.columns) {
              const item = new vscode.CompletionItem(col.name, vscode.CompletionItemKind.Field);
              item.detail = `${matchedAlias.table}.${col.name} (${col.nativeType})`;
              item.documentation = col.comment || (col.isPrimaryKey ? 'Primary Key' : undefined);
              items.push(item);
            }
            return items;
          }
        }
      }

      // Match database name -> suggest tables & views
      const dbs = await this.metadataCache.getDatabases(binding.connectionId);
      const matchedDb = dbs.find((d) => d.name.toLowerCase() === qualLower);
      if (matchedDb) {
        const [tables, views] = await Promise.all([
          this.metadataCache.getTables(binding.connectionId, matchedDb.name),
          this.metadataCache.getViews(binding.connectionId, matchedDb.name),
        ]);
        for (const t of tables) {
          const item = new vscode.CompletionItem(t.name, vscode.CompletionItemKind.Struct);
          item.detail = 'Table';
          items.push(item);
        }
        for (const v of views) {
          const item = new vscode.CompletionItem(v.name, vscode.CompletionItemKind.Interface);
          item.detail = 'View';
          items.push(item);
        }
        return items;
      }

      return items;
    }

    if (ctx.kind === 'join_on' && binding.database) {
      // Suggest FK-based JOIN ON conditions between tables in scope
      const detailsList = await Promise.all(
        ctx.aliases.map(async (ref) => ({
          ref,
          details: await this.metadataCache.getTableDetails(
            binding.connectionId,
            ref.database ?? binding.database!,
            ref.table
          ),
        }))
      );

      for (const src of detailsList) {
        if (!src.details) continue;
        for (const fk of src.details.foreignKeys) {
          const target = detailsList.find(
            (t) =>
              t.ref.table.toLowerCase() === fk.referencedTable.toLowerCase()
          );
          if (target) {
            const condition = `${src.ref.alias}.${fk.columnName} = ${target.ref.alias}.${fk.referencedColumn}`;
            const item = new vscode.CompletionItem(condition, vscode.CompletionItemKind.Snippet);
            item.detail = `FK ${fk.name}`;
            item.sortText = `0_${condition}`;
            items.push(item);
          }
        }
      }
    }

    if (ctx.kind === 'table_source') {
      const dbs = await this.metadataCache.getDatabases(binding.connectionId);
      for (const db of dbs) {
        const item = new vscode.CompletionItem(db.name, vscode.CompletionItemKind.Module);
        item.detail = 'Database';
        items.push(item);
      }
      if (binding.database) {
        const [tables, views] = await Promise.all([
          this.metadataCache.getTables(binding.connectionId, binding.database),
          this.metadataCache.getViews(binding.connectionId, binding.database),
        ]);
        for (const t of tables) {
          const item = new vscode.CompletionItem(t.name, vscode.CompletionItemKind.Struct);
          item.detail = `Table (${binding.database})`;
          item.sortText = `0_${t.name}`;
          items.push(item);
        }
        for (const v of views) {
          const item = new vscode.CompletionItem(v.name, vscode.CompletionItemKind.Interface);
          item.detail = `View (${binding.database})`;
          item.sortText = `1_${v.name}`;
          items.push(item);
        }
      }
      return items;
    }

    // General context: in-scope columns + tables + keywords
    if (binding.database) {
      for (const ref of ctx.aliases) {
        const db = ref.database ?? binding.database;
        const details = await this.metadataCache.getTableDetails(
          binding.connectionId,
          db,
          ref.table
        );
        if (details) {
          for (const col of details.columns) {
            const item = new vscode.CompletionItem(col.name, vscode.CompletionItemKind.Field);
            item.detail = `${ref.alias}.${col.name} (${col.nativeType})`;
            item.sortText = `0_${col.name}`;
            items.push(item);
          }
        }
      }

      const tables = await this.metadataCache.getTables(binding.connectionId, binding.database);
      for (const t of tables) {
        const item = new vscode.CompletionItem(t.name, vscode.CompletionItemKind.Struct);
        item.detail = 'Table';
        item.sortText = `1_${t.name}`;
        items.push(item);
      }
    }

    items.push(...this.keywordItems());
    return items;
  }

  private keywordItems(): vscode.CompletionItem[] {
    const kw = MYSQL_KEYWORDS.map((word) => {
      const item = new vscode.CompletionItem(word, vscode.CompletionItemKind.Keyword);
      item.sortText = `2_${word}`;
      return item;
    });
    const fn = MYSQL_FUNCTIONS.map((name) => {
      const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Function);
      item.sortText = `3_${name}`;
      return item;
    });
    return [...kw, ...fn];
  }
}
