import type { ExplainPlanData, ExplainPlanNode } from '../../shared/models.js';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function toStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toStrArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v): v is string => typeof v === 'string');
  return out.length > 0 ? out : undefined;
}

function buildTableWarnings(tableObj: JsonRecord): string[] {
  const warnings: string[] = [];
  const accessType = toStr(tableObj.access_type);
  const key = toStr(tableObj.key);
  const possibleKeys = toStrArray(tableObj.possible_keys);

  if (accessType === 'ALL') {
    warnings.push('Full Table Scan');
  } else if (accessType === 'index') {
    warnings.push('Full Index Scan');
  }
  if (tableObj.using_filesort === true) {
    warnings.push('Using filesort');
  }
  if (tableObj.using_temporary_table === true) {
    warnings.push('Using temporary');
  }
  if (!key && possibleKeys && possibleKeys.length > 0) {
    warnings.push('No index used');
  }
  return warnings;
}

/**
 * Parses MySQL's `EXPLAIN FORMAT=JSON` output into a hierarchical tree of
 * `ExplainPlanNode` objects with cost estimates and performance warnings.
 */
export function parseMysqlExplainJson(rawJson: string, sql: string): ExplainPlanData {
  let idCounter = 1;
  const nextId = () => `n${idCounter++}`;

  const parseSubqueries = (obj: JsonRecord, children: ExplainPlanNode[]) => {
    const attached = obj.attached_subqueries;
    if (Array.isArray(attached)) {
      for (const sub of attached) {
        if (isRecord(sub) && isRecord(sub.query_block)) {
          children.push(parseQueryBlock(sub.query_block, 'Attached Subquery'));
        }
      }
    }
    if (isRecord(obj.materialized_from_subquery) && isRecord(obj.materialized_from_subquery.query_block)) {
      children.push(parseQueryBlock(obj.materialized_from_subquery.query_block, 'Materialized Subquery'));
    }
    if (isRecord(obj.table) && isRecord(obj.table.materialized_from_subquery)) {
      const mfs = obj.table.materialized_from_subquery;
      if (isRecord(mfs.query_block)) {
        children.push(parseQueryBlock(mfs.query_block, 'Materialized Subquery'));
      }
    }
  };

  const parseTableNode = (tableObj: JsonRecord): ExplainPlanNode => {
    const costInfo = isRecord(tableObj.cost_info) ? tableObj.cost_info : undefined;
    const readCost = toNum(costInfo?.read_cost);
    const evalCost = toNum(costInfo?.eval_cost);
    const prefixCost = toNum(costInfo?.prefix_cost);
    const cost =
      prefixCost ??
      (readCost !== undefined && evalCost !== undefined
        ? Math.round((readCost + evalCost) * 100) / 100
        : readCost ?? evalCost);

    const children: ExplainPlanNode[] = [];
    parseSubqueries(tableObj, children);

    const tableName = toStr(tableObj.table_name);
    const accessType = toStr(tableObj.access_type);
    const operation = tableName
      ? `${accessType ? `${accessType.toUpperCase()} ` : ''}Scan: ${tableName}`
      : 'Table Scan';

    return {
      id: nextId(),
      operation,
      table: tableName,
      alias: toStr(tableObj.alias),
      accessType,
      key: toStr(tableObj.key),
      possibleKeys: toStrArray(tableObj.possible_keys),
      keyLength: toStr(tableObj.key_length),
      rowsExamined: toNum(tableObj.rows_examined_per_scan),
      rowsProduced: toNum(tableObj.rows_produced_per_join),
      filtered: toNum(tableObj.filtered),
      cost,
      attachedCondition: toStr(tableObj.attached_condition),
      warnings: buildTableWarnings(tableObj),
      children,
    };
  };

  const parsePlanContent = (obj: JsonRecord, label?: string): ExplainPlanNode[] => {
    const nodes: ExplainPlanNode[] = [];

    if (isRecord(obj.ordering_operation)) {
      const ord = obj.ordering_operation;
      const warnings: string[] = [];
      if (ord.using_filesort === true) warnings.push('Using filesort');
      if (ord.using_temporary_table === true) warnings.push('Using temporary');
      nodes.push({
        id: nextId(),
        operation: label ? `${label} (ORDER BY)` : 'ORDER BY (Sort)',
        warnings,
        children: parsePlanContent(ord),
      });
      return nodes;
    }

    if (isRecord(obj.grouping_operation)) {
      const grp = obj.grouping_operation;
      const warnings: string[] = [];
      if (grp.using_filesort === true) warnings.push('Using filesort');
      if (grp.using_temporary_table === true) warnings.push('Using temporary');
      nodes.push({
        id: nextId(),
        operation: label ? `${label} (GROUP BY)` : 'GROUP BY (Aggregate)',
        warnings,
        children: parsePlanContent(grp),
      });
      return nodes;
    }

    if (isRecord(obj.duplicates_removal)) {
      const dup = obj.duplicates_removal;
      const warnings: string[] = [];
      if (dup.using_temporary_table === true) warnings.push('Using temporary');
      if (dup.using_filesort === true) warnings.push('Using filesort');
      nodes.push({
        id: nextId(),
        operation: label ? `${label} (DISTINCT)` : 'DISTINCT (Remove Duplicates)',
        warnings,
        children: parsePlanContent(dup),
      });
      return nodes;
    }

    if (isRecord(obj.union_result)) {
      const ur = obj.union_result;
      const warnings: string[] = [];
      if (ur.using_temporary_table === true) warnings.push('Using temporary');
      const children: ExplainPlanNode[] = [];
      if (Array.isArray(ur.query_specifications)) {
        for (const qs of ur.query_specifications) {
          if (isRecord(qs) && isRecord(qs.query_block)) {
            children.push(parseQueryBlock(qs.query_block, 'UNION Branch'));
          }
        }
      }
      nodes.push({
        id: nextId(),
        operation: toStr(ur.table_name) ? `UNION (${toStr(ur.table_name)})` : 'UNION Result',
        warnings,
        children,
      });
      return nodes;
    }

    if (Array.isArray(obj.nested_loop)) {
      const children: ExplainPlanNode[] = [];
      for (const item of obj.nested_loop) {
        if (isRecord(item) && isRecord(item.table)) {
          children.push(parseTableNode(item.table));
        }
      }
      if (children.length > 0) {
        nodes.push({
          id: nextId(),
          operation: label ? `${label} (Nested Loop Join)` : 'Nested Loop Join',
          warnings: [],
          children,
        });
      }
      return nodes;
    }

    if (isRecord(obj.table)) {
      nodes.push(parseTableNode(obj.table));
      return nodes;
    }

    if (isRecord(obj.query_block)) {
      nodes.push(parseQueryBlock(obj.query_block, label));
      return nodes;
    }

    const msg = toStr(obj.message);
    if (msg) {
      nodes.push({
        id: nextId(),
        operation: msg,
        warnings: [],
        children: [],
      });
    }

    return nodes;
  };

  const parseQueryBlock = (qb: JsonRecord, label?: string): ExplainPlanNode => {
    const selectId = toNum(qb.select_id);
    const costInfo = isRecord(qb.cost_info) ? qb.cost_info : undefined;
    const cost = toNum(costInfo?.query_cost);
    const children = parsePlanContent(qb);
    parseSubqueries(qb, children);

    const title = label
      ? selectId !== undefined
        ? `${label} #${selectId}`
        : label
      : selectId !== undefined
        ? `Query Block #${selectId}`
        : 'Query Block';

    return {
      id: nextId(),
      operation: title,
      cost,
      warnings: [],
      children,
    };
  };

  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!isRecord(parsed)) {
      return { format: 'json', raw: rawJson, sql };
    }
    if (isRecord(parsed.query_block)) {
      const root = parseQueryBlock(parsed.query_block);
      return {
        format: 'json',
        raw: rawJson,
        root,
        queryCost: root.cost,
        sql,
      };
    }
    return { format: 'json', raw: rawJson, sql };
  } catch {
    return { format: 'json', raw: rawJson, sql };
  }
}
