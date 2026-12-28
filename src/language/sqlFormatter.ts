export interface SqlFormatOptions {
  indentSize?: number;
  uppercaseKeywords?: boolean;
}

type TokenKind = 'word' | 'string' | 'ident' | 'comment' | 'punct' | 'symbol';

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'ALL', 'FROM', 'WHERE', 'AS', 'ON', 'USING',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'RLIKE', 'REGEXP',
  'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET',
  'UNION', 'INTERSECT', 'EXCEPT', 'WITH', 'RECURSIVE',
  'INSERT', 'IGNORE', 'INTO', 'VALUES', 'VALUE', 'DUPLICATE', 'KEY',
  'UPDATE', 'SET', 'DELETE', 'REPLACE', 'TRUNCATE',
  'CREATE', 'ALTER', 'DROP', 'RENAME', 'SHOW', 'DESCRIBE', 'EXPLAIN', 'ANALYZE',
  'TABLE', 'DATABASE', 'SCHEMA', 'VIEW', 'INDEX', 'UNIQUE', 'PRIMARY',
  'FOREIGN', 'REFERENCES', 'CONSTRAINT', 'ADD', 'MODIFY', 'CHANGE', 'COLUMN',
  'DEFAULT', 'AUTO_INCREMENT', 'COMMENT', 'ENGINE', 'CHARSET', 'COLLATE',
  'IF', 'FOR', 'LOCK', 'SHARE', 'MODE', 'BEGIN', 'COMMIT', 'ROLLBACK',
  'TRUE', 'FALSE', 'CAST', 'CONVERT', 'INTERVAL', 'OVER', 'PARTITION',
  'ROWS', 'RANGE', 'UNBOUNDED', 'PRECEDING', 'FOLLOWING', 'CURRENT', 'ROW',
]);

const MAJOR_CLAUSES = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY',
  'LIMIT', 'OFFSET', 'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT',
  'INSERT INTO', 'INSERT IGNORE INTO', 'REPLACE INTO', 'VALUES',
  'UPDATE', 'SET', 'DELETE FROM', 'WITH', 'WITH RECURSIVE',
  'ON DUPLICATE KEY UPDATE',
]);

const JOIN_CLAUSES = new Set([
  'JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN',
  'LEFT OUTER JOIN', 'RIGHT OUTER JOIN', 'FULL OUTER JOIN',
  'CROSS JOIN', 'NATURAL JOIN',
]);

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    // Line comments -- and #
    if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && (i + 2 >= len || /\s/.test(sql[i + 2])))) {
      const nl = sql.indexOf('\n', i);
      const end = nl === -1 ? len : nl;
      const val = sql.slice(i, end).trimEnd();
      tokens.push({ kind: 'comment', value: val, upper: val });
      i = nl === -1 ? len : nl + 1;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      const val = sql.slice(i, end);
      tokens.push({ kind: 'comment', value: val, upper: val });
      i = end;
      continue;
    }

    // Single/double quoted strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '\\') {
          j += 2;
          continue;
        }
        if (sql[j] === q) {
          if (sql[j + 1] === q) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      const val = sql.slice(i, j);
      tokens.push({ kind: 'string', value: val, upper: val });
      i = j;
      continue;
    }

    // Backtick identifiers
    if (ch === '`') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '`') {
          if (sql[j + 1] === '`') {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      const val = sql.slice(i, j);
      tokens.push({ kind: 'ident', value: val, upper: val });
      i = j;
      continue;
    }

    // Punctuation
    if (ch === '(' || ch === ')' || ch === ',' || ch === ';' || ch === '.') {
      tokens.push({ kind: 'punct', value: ch, upper: ch });
      i++;
      continue;
    }

    // Multi-char operators
    const two = sql.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', ':=', '->', '<<', '>>', '&&', '||'].includes(two)) {
      if (sql.slice(i, i + 3) === '->>') {
        tokens.push({ kind: 'symbol', value: '->>', upper: '->>' });
        i += 3;
      } else {
        tokens.push({ kind: 'symbol', value: two, upper: two });
        i += 2;
      }
      continue;
    }

    if ('=<>+-*/%&|^~!:?@'.includes(ch)) {
      tokens.push({ kind: 'symbol', value: ch, upper: ch });
      i++;
      continue;
    }

    // Words / numbers
    let j = i;
    while (
      j < len &&
      !/[\s`'"(),;.#=<>+\-*/%&|^~!:?@]/.test(sql[j])
    ) {
      j++;
    }
    if (j === i) {
      tokens.push({ kind: 'symbol', value: ch, upper: ch });
      i++;
    } else {
      const val = sql.slice(i, j);
      tokens.push({ kind: 'word', value: val, upper: val.toUpperCase() });
      i = j;
    }
  }

  return tokens;
}

function formatSingleStatement(tokens: Token[], indentUnit: string, upperKw: boolean): string {
  if (tokens.length === 0) return '';

  const wordOut = (tok: Token): string => {
    if (tok.kind === 'word' && upperKw && SQL_KEYWORDS.has(tok.upper)) {
      return tok.upper;
    }
    return tok.value;
  };

  const peekWord = (idx: number): string | undefined => {
    const t = tokens[idx];
    return t?.kind === 'word' ? t.upper : undefined;
  };

  const lines: string[] = [];
  let current = '';
  let indentLevel = 0;
  let inSelectList = false;
  let inWhereOrHaving = false;
  let inBetween = false;
  const parenDepthIsSubquery: boolean[] = [];

  const pad = (level = indentLevel) => indentUnit.repeat(Math.max(0, level));

  const flush = () => {
    const trimmed = current.trimEnd();
    if (trimmed.length > 0) {
      lines.push(trimmed);
    }
    current = '';
  };

  const startNewLine = (level = indentLevel) => {
    flush();
    current = pad(level);
  };

  const appendToken = (text: string, noSpaceBefore = false) => {
    if (current.trim().length === 0) {
      current = current.length > 0 ? current + text : pad(indentLevel) + text;
      return;
    }
    if (
      noSpaceBefore ||
      current.endsWith('(') ||
      current.endsWith('.') ||
      current.endsWith(' ')
    ) {
      current += text;
    } else {
      current += ` ${text}`;
    }
  };

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];

    // Comments
    if (tok.kind === 'comment') {
      if (tok.value.startsWith('--') || tok.value.startsWith('#')) {
        if (current.trim().length > 0) {
          current += ` ${tok.value}`;
          flush();
        } else {
          lines.push(`${pad()}${tok.value}`);
        }
      } else {
        appendToken(tok.value);
      }
      i++;
      continue;
    }

    // Check multi-word major/join clauses
    if (tok.kind === 'word') {
      const w1 = tok.upper;
      const w2 = peekWord(i + 1);
      const w3 = peekWord(i + 2);
      const w4 = peekWord(i + 3);

      const four = w2 && w3 && w4 ? `${w1} ${w2} ${w3} ${w4}` : '';
      const three = w2 && w3 ? `${w1} ${w2} ${w3}` : '';
      const two = w2 ? `${w1} ${w2}` : '';

      const matched =
        (MAJOR_CLAUSES.has(four) || JOIN_CLAUSES.has(four) ? { phrase: four, count: 4 } : undefined) ??
        (MAJOR_CLAUSES.has(three) || JOIN_CLAUSES.has(three) ? { phrase: three, count: 3 } : undefined) ??
        (MAJOR_CLAUSES.has(two) || JOIN_CLAUSES.has(two) ? { phrase: two, count: 2 } : undefined) ??
        (MAJOR_CLAUSES.has(w1) || JOIN_CLAUSES.has(w1) ? { phrase: w1, count: 1 } : undefined);

      if (matched) {
        const phraseOut = upperKw
          ? matched.phrase
          : tokens
              .slice(i, i + matched.count)
              .map((t) => t.value)
              .join(' ');
        const isJoin = JOIN_CLAUSES.has(matched.phrase);
        inBetween = false;
        inSelectList = matched.phrase === 'SELECT';
        inWhereOrHaving = matched.phrase === 'WHERE' || matched.phrase === 'HAVING';

        if (current.trim().length > 0) {
          startNewLine(isJoin ? indentLevel : indentLevel);
        } else {
          current = pad(indentLevel);
        }
        appendToken(phraseOut);
        if (matched.phrase === 'SELECT' || matched.phrase === 'SET') {
          // Keep simple single-item SELECT/SET on line or break on commas
        }
        i += matched.count;
        continue;
      }

      if (w1 === 'BETWEEN') {
        inBetween = true;
        appendToken(wordOut(tok));
        i++;
        continue;
      }

      if ((w1 === 'AND' || w1 === 'OR') && inWhereOrHaving && !inBetween && parenDepthIsSubquery.every((b) => b)) {
        startNewLine(indentLevel + 1);
        appendToken(wordOut(tok));
        i++;
        continue;
      }

      if (w1 === 'AND' && inBetween) {
        inBetween = false;
        appendToken(wordOut(tok));
        i++;
        continue;
      }

      if (w1 === 'ON' && current.trim().length > 0) {
        appendToken(wordOut(tok));
        inWhereOrHaving = true;
        i++;
        continue;
      }

      if (w1 === 'WHEN' || w1 === 'ELSE') {
        startNewLine(indentLevel + 1);
        appendToken(wordOut(tok));
        i++;
        continue;
      }

      if (w1 === 'END') {
        startNewLine(indentLevel);
        appendToken(wordOut(tok));
        i++;
        continue;
      }

      appendToken(wordOut(tok));
      i++;
      continue;
    }

    // Opening parenthesis
    if (tok.kind === 'punct' && tok.value === '(') {
      const nextWord = peekWord(i + 1);
      const isSubquery = nextWord === 'SELECT' || nextWord === 'WITH';
      parenDepthIsSubquery.push(isSubquery);
      appendToken('(');
      if (isSubquery) {
        indentLevel++;
        startNewLine(indentLevel);
      }
      i++;
      continue;
    }

    // Closing parenthesis
    if (tok.kind === 'punct' && tok.value === ')') {
      const isSubquery = parenDepthIsSubquery.pop() ?? false;
      if (isSubquery) {
        indentLevel = Math.max(0, indentLevel - 1);
        startNewLine(indentLevel);
      }
      appendToken(')', true);
      i++;
      continue;
    }

    // Comma
    if (tok.kind === 'punct' && tok.value === ',') {
      appendToken(',', true);
      if (inSelectList && parenDepthIsSubquery.length === 0) {
        startNewLine(indentLevel + 1);
      } else if (
        inSelectList &&
        parenDepthIsSubquery.length > 0 &&
        parenDepthIsSubquery[parenDepthIsSubquery.length - 1]
      ) {
        startNewLine(indentLevel + 1);
      }
      i++;
      continue;
    }

    // Dot (no spaces around table.col)
    if (tok.kind === 'punct' && tok.value === '.') {
      appendToken('.', true);
      i++;
      continue;
    }

    // Semicolon
    if (tok.kind === 'punct' && tok.value === ';') {
      appendToken(';', true);
      flush();
      i++;
      continue;
    }

    // JSON arrows or operators
    appendToken(tok.value);
    i++;
  }

  flush();
  return lines.join('\n');
}

/**
 * Formats one or more MySQL statements cleanly while preserving string literals,
 * backtick identifiers, comments, and `DELIMITER` blocks verbatim.
 */
export function formatMySql(sql: string, options?: SqlFormatOptions): string {
  const trimmed = sql.trim();
  if (!trimmed) {
    return sql;
  }

  // Keep DELIMITER scripts intact (only trim trailing whitespace) to avoid breaking stored procedures
  if (/^\s*DELIMITER\s+\S+/im.test(trimmed)) {
    return sql;
  }

  const indentUnit = ' '.repeat(Math.max(1, options?.indentSize ?? 2));
  const upperKw = options?.uppercaseKeywords ?? true;
  const tokens = tokenize(trimmed);
  if (tokens.length === 0) {
    return sql;
  }

  const statements: Token[][] = [];
  let current: Token[] = [];
  for (const tok of tokens) {
    current.push(tok);
    if (tok.kind === 'punct' && tok.value === ';') {
      statements.push(current);
      current = [];
    }
  }
  if (current.length > 0) {
    statements.push(current);
  }

  return statements
    .map((stmt) => formatSingleStatement(stmt, indentUnit, upperKw))
    .filter((s) => s.length > 0)
    .join('\n\n');
}
