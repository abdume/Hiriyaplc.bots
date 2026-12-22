import React, {
  useState,
  useMemo,
  useCallback,
  useRef,
  useEffect,
  useDeferredValue,
} from 'react';
import {
  ArrowLeft,
  ArrowDown,
  ArrowRight,
  Search,
  Plus,
  SlidersHorizontal,
  Filter,
  Send,
  Share2,
  MoreHorizontal,
  Trash2,
  PieChart,
  BarChart3,
  Settings,
  Edit3,
  Calendar,
  FileEdit,
  X,
  Check,
  ChevronLeft,
  ChevronRight,
  PaintBucket,
  Copy,
  Crosshair,
  Lock,
  Unlock,
  CheckSquare,
  RotateCcw,
  Scissors,
  ClipboardPaste,
  Upload,
  FileSpreadsheet,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import { BotTable, ColumnDef, BotRow } from '../types';

interface TableViewProps {
  bot: BotTable;
  onBack: () => void;
  onUpdateBot: (updatedBot: BotTable) => void;
  onOpenColumnProperties: (column: ColumnDef) => void;
  onOpenLiveTester: () => void;
  onOpenFilterModal: () => void;
  onOpenPivotGraph: () => void;
  onOpenReports?: () => void;
  onOpenBotSettings?: () => void;
  onExportCsv: () => void;
  onAddColumn: () => void;
}

interface PreparedColumnMeta {
  col: ColumnDef;
  isAmount: boolean;
  isNumber: boolean;
  isNumeric: boolean;
  isCheckbox: boolean;
  isDate: boolean;
  isFormula: boolean;
  symbol: string;
  decimals: number;
  widthStyle: React.CSSProperties;
  cellStyle: React.CSSProperties;
  spanStyle: React.CSSProperties;
}

const ROW_FILL_PRESETS = [
  { label: 'Warm Yellow', hex: '#FFF9C4' },
  { label: 'Light Green', hex: '#DCEDC8' },
  { label: 'Sky Blue', hex: '#BBDEFB' },
  { label: 'Soft Red', hex: '#FFCDD2' },
  { label: 'Soft Purple', hex: '#F3E5F5' },
  { label: 'Light Gray', hex: '#F5F5F5' },
];

const QUICK_FX_FUNCTIONS = [
  { label: 'SUM', snippet: 'SUM(' },
  { label: 'SUMIF', snippet: 'SUMIF(' },
  { label: 'SUMIFS', snippet: 'SUMIFS(' },
  { label: 'FILTER', snippet: 'FILTER(' },
  { label: 'IF', snippet: 'IF(' },
  { label: 'AVERAGE', snippet: 'AVERAGE(' },
  { label: 'COUNTIF', snippet: 'COUNTIF(' },
  { label: 'ABS', snippet: 'ABS(' },
  { label: 'TODAY', snippet: 'TODAY()' },
];

function colIndexToLetters(oneBasedIndex: number): string {
  let n = oneBasedIndex;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function lettersToColIndex(letters: string): number {
  return letters
    .toUpperCase()
    .split('')
    .reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
}

function cleanNumericInputString(raw: string): string {
  let s = raw
    .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/\s*\/[-=]\s*$/, '')
    .trim();
  if (!s) return '';
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  // Strip currency codes/symbols cleanly (avoid leaving stray dots from "Br.")
  s = s
    .replace(/^(?:ETB|USD|EUR|GBP|CAD|AUD|Birr|ብር|Br\.?|\$|€|£|¥)+\s*/i, '')
    .replace(/\s*(?:ETB|USD|EUR|GBP|CAD|AUD|Birr|ብር|Br\.?|\$|€|£|¥)+$/i, '')
    .replace(/,/g, '')
    .trim();
  if (negative && s && !s.startsWith('-')) {
    s = `-${s}`;
  }
  return s;
}

function parseNumericValue(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  const s = String(raw).replace(/\u00A0/g, ' ').trim();
  if (!s || s.startsWith('=')) return 0;
  const cleaned = cleanNumericInputString(s);
  if (!cleaned) return 0;
  const numMatch = cleaned.match(/^-?\d+(?:\.\d+)?/) || cleaned.match(/-?\d+(?:\.\d+)?/);
  if (!numMatch) return 0;
  const parsed = Number(numMatch[0]);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseStrictNumeric(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (raw === undefined || raw === null) return null;
  const s = String(raw).replace(/\u00A0/g, ' ').trim();
  if (!s || s.startsWith('=')) return null;
  const cleaned = cleanNumericInputString(s);
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

interface SnapshotEvalCache {
  columnsRef: ColumnDef[];
  cells: Map<string, unknown>;
  ranges: Map<string, unknown[]>;
}

const evalCacheByRows = new WeakMap<BotRow[], SnapshotEvalCache>();

function getEvalCache(rows: BotRow[], columns: ColumnDef[]): SnapshotEvalCache {
  const existing = evalCacheByRows.get(rows);
  if (existing && existing.columnsRef === columns) {
    return existing;
  }
  const fresh: SnapshotEvalCache = {
    columnsRef: columns,
    cells: new Map(),
    ranges: new Map(),
  };
  evalCacheByRows.set(rows, fresh);
  return fresh;
}

function evaluateSimpleFormula(
  rawExpr: string,
  row: BotRow,
  columns: ColumnDef[],
  rows: BotRow[] = [row],
  rowIndex = Math.max(0, rows.indexOf(row)),
  depth = 0,
  visited?: Set<string>,
): string | number {
  if (depth > 25) return rawExpr;
  const source = rawExpr.trim();
  if (!source.startsWith('=')) return rawExpr;

  const cache = getEvalCache(rows, columns);
  const activeVisited = visited || new Set<string>();
  const normalizeColKey = (rawName: string): string =>
    rawName.replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const colMap = new Map<string, ColumnDef>();
  const colByLowerName = new Map<string, ColumnDef>();
  for (let i = 0; i < columns.length; i++) {
    colMap.set(colIndexToLetters(i + 1), columns[i]);
    const lowerName = normalizeColKey(columns[i].name || '');
    if (lowerName && !colByLowerName.has(lowerName)) {
      colByLowerName.set(lowerName, columns[i]);
    }
  }

  const num = (v: unknown): number => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (Array.isArray(v)) return v.length > 0 ? num(v[0]) : 0;
    return parseNumericValue(v);
  };

  const toBool = (v: unknown): boolean => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0 && Number.isFinite(v);
    if (v === null || v === undefined) return false;
    const s = String(v).trim().toLowerCase();
    if (!s || s === 'false' || s === '0') return false;
    return true;
  };

  const resolveCellAt = (targetRowIdx: number, col: ColumnDef): unknown => {
    const target = rows[targetRowIdx];
    if (!target) return '';
    const cacheKey = `${targetRowIdx}:${col.id}`;
    if (cache.cells.has(cacheKey)) {
      return cache.cells.get(cacheKey);
    }
    if (activeVisited.has(cacheKey)) {
      return 0;
    }
    const rawVal = target[col.id];
    if (typeof rawVal === 'string' && rawVal.trim().startsWith('=')) {
      activeVisited.add(cacheKey);
      const evaluated = evaluateSimpleFormula(
        rawVal,
        target,
        columns,
        rows,
        targetRowIdx,
        depth + 1,
        activeVisited,
      );
      activeVisited.delete(cacheKey);
      cache.cells.set(cacheKey, evaluated);
      return evaluated;
    }
    const out = rawVal === undefined || rawVal === null ? '' : rawVal;
    cache.cells.set(cacheKey, out);
    return out;
  };

  const cell = (ref: string): unknown => {
    const m = ref.match(/^\$?([A-Z]+)\$?(\d+)$/i);
    if (!m) return '';
    const rIdx = Number(m[2]) - 1;
    const col = colMap.get(m[1].toUpperCase());
    if (!col || rIdx < 0 || rIdx >= rows.length) return '';
    return resolveCellAt(rIdx, col);
  };

  const flatten = (v: unknown): unknown[] =>
    Array.isArray(v) ? v.flatMap(flatten) : [v];

  const criteria = (v: unknown, c: unknown): boolean => {
    const vBlank = v === '' || v === null || v === undefined;
    if (c === '' || c === null || c === undefined) {
      return vBlank;
    }
    const cStr = String(c);
    const m = cStr.match(/^(>=|<=|<>|!=|>|<|=)(.*)$/);
    if (!m) {
      if (cStr.includes('*') || cStr.includes('?')) {
        const escaped = cStr
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.');
        return new RegExp(`^${escaped}$`, 'i').test(String(v ?? '').trim());
      }
      if (vBlank) return false;
      const vDate = parseComparableFormulaDate(v);
      const cDate = parseComparableFormulaDate(cStr);
      if (vDate && cDate) {
        return compareComparableDates(vDate, cDate, '=') === true;
      }
      const vStr = String(v).trim().toLowerCase();
      const rhsLower = cStr.trim().toLowerCase();
      if (vStr === rhsLower) return true;
      const aNum = parseStrictNumeric(v);
      const bNum = parseStrictNumeric(cStr);
      return aNum !== null && bNum !== null && aNum === bNum;
    }
    const op = m[1];
    const rhs = m[2].replace(/^"|"$/g, '').trim();
    if (op === '=' && rhs === '') return vBlank;
    if ((op === '<>' || op === '!=') && rhs === '') return !vBlank;

    const vDateOp = !vBlank ? parseComparableFormulaDate(v) : null;
    const rhsDateOp = parseComparableFormulaDate(rhs);
    if (vDateOp && rhsDateOp) {
      const dtMatch = compareComparableDates(vDateOp, rhsDateOp, op);
      if (dtMatch !== null) return dtMatch;
    }

    const aNum = parseStrictNumeric(v);
    const bNum = parseStrictNumeric(rhs);
    if (op === '>' || op === '<' || op === '>=' || op === '<=') {
      if (vBlank) return false;
      if (aNum !== null && bNum !== null) {
        return op === '>'
          ? aNum > bNum
          : op === '<'
          ? aNum < bNum
          : op === '>='
          ? aNum >= bNum
          : aNum <= bNum;
      }
      const sa = String(v ?? '').toLowerCase();
      const sb = rhs.toLowerCase();
      return op === '>'
        ? sa > sb
        : op === '<'
        ? sa < sb
        : op === '>='
        ? sa >= sb
        : sa <= sb;
    }
    const eq =
      !vBlank &&
      (String(v).trim().toLowerCase() === rhs.toLowerCase() ||
        (aNum !== null && bNum !== null && aNum === bNum));
    return op === '=' ? eq : !eq;
  };

  const applyBinaryScalarOrArray = (
    a: unknown,
    b: unknown,
    fn: (x: unknown, y: unknown) => unknown,
  ): unknown => {
    if (Array.isArray(a)) {
      return a.map((item, idx) => fn(item, Array.isArray(b) ? b[idx] : b));
    }
    if (Array.isArray(b)) {
      return b.map((item) => fn(a, item));
    }
    return fn(a, b);
  };

  const normalizedBody = source
    .slice(1)
    .replace(/\u00A0/g, ' ')
    .replace(/[×＊]/g, '*')
    .replace(/[÷／]/g, '/');

  const tokens =
    normalizedBody.match(
      /\s*(\{[^}]+\}\s*\[\s*\$?\d+\s*:\s*\$?\d+\s*\]|\$?[A-Za-z_][A-Za-z0-9_.]*\s*\[\s*\$?\d+\s*:\s*\$?\d+\s*\]|\$?[A-Z]+\$?\d+|\{[^}]+\}|(?:\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{1,2}-\d{1,2})|(?:\d+(?:\.\d+)?|\.\d+)|"(?:[^"]|"")*"|'(?:[^'\\]|\\.)*'|<=|>=|<>|\$?[A-Za-z_][A-Za-z0-9_.]*|[()+\-*/^%,:<>=])\s*/gi,
    ) || [];
  let pos = 0;
  const peek = () => tokens[pos]?.trim() || '';
  const pop = () => tokens[pos++]?.trim() || '';

  const resolveBracketRange = (rawColIdent: string, r1Str: string, r2Str: string): unknown[] => {
    const targetName = normalizeColKey(rawColIdent);
    const c = colByLowerName.get(targetName) || colMap.get(targetName.toUpperCase());
    if (!c) return [];
    const r1 = Math.min(Number(r1Str), Number(r2Str));
    const r2 = Math.max(Number(r1Str), Number(r2Str));
    const rangeKey = `BRACE:${c.id}:${r1}:${r2}`;
    const cachedRange = cache.ranges.get(rangeKey);
    if (cachedRange) return cachedRange;
    const out: unknown[] = [];
    const clampedR2 = Math.min(rows.length, r2);
    for (let r = Math.max(1, r1); r <= clampedR2; r++) {
      out.push(resolveCellAt(r - 1, c));
    }
    cache.ranges.set(rangeKey, out);
    return out;
  };

  const primary = (): unknown => {
    const t = pop();
    if (!t) return 0;
    if (t === '(') {
      const v = compare();
      if (peek() === ')') pop();
      return v;
    }
    if (t.startsWith('"')) return t.slice(1, -1).replace(/""/g, '"');
    if (t.startsWith("'")) return t.slice(1, -1).replace(/\\'/g, "'");
    if (/^(?:\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{1,2}-\d{1,2})$/.test(t) && parseComparableFormulaDate(t)) {
      return t;
    }
    if (/^(?:\d|\.\d)/.test(t)) return Number(t);
    if (t.startsWith('{')) {
      const mBraceRange = t.match(/^\{([^}]+)\}\s*\[\s*\$?(\d+)\s*:\s*\$?(\d+)\s*\]$/);
      if (mBraceRange) {
        return resolveBracketRange(mBraceRange[1], mBraceRange[2], mBraceRange[3]);
      }
      const targetName = normalizeColKey(t.slice(1, -1));
      const c = colByLowerName.get(targetName) || colMap.get(targetName.toUpperCase());
      return c ? resolveCellAt(rowIndex, c) : 0;
    }
    const mUnbracedRange = t.match(/^\$?([A-Za-z_][A-Za-z0-9_.]*)\s*\[\s*\$?(\d+)\s*:\s*\$?(\d+)\s*\]$/);
    if (mUnbracedRange) {
      return resolveBracketRange(mUnbracedRange[1], mUnbracedRange[2], mUnbracedRange[3]);
    }
    if (/^\$?[A-Z]+\$?\d+$/i.test(t)) return cell(t);
    if (/^\$?[A-Za-z_]/.test(t)) {
      const cleanIdent = t.replace(/^\$/, '');
      const name = cleanIdent.toUpperCase();
      if (name === 'TRUE') return true;
      if (name === 'FALSE') return false;
      if (peek() !== '(') {
        const namedCol = colByLowerName.get(normalizeColKey(cleanIdent));
        if (namedCol) return resolveCellAt(rowIndex, namedCol);
        const letterCol = colMap.get(name);
        if (letterCol) return resolveCellAt(rowIndex, letterCol);
        return 0;
      }
      pop(); // consume '('
      const args: unknown[] = [];
      while (peek() && peek() !== ')') {
        args.push(compare());
        if (peek() === ',') pop();
        else break;
      }
      if (peek() === ')') pop();

      if (name === 'IF') {
        return toBool(args[0]) ? args[1] ?? '' : args[2] ?? '';
      }
      if (name === 'NOT') {
        return !toBool(args[0]);
      }
      if (name === 'AND') {
        const all = flatten(args);
        return all.every((item) => toBool(item));
      }
      if (name === 'OR') {
        const all = flatten(args);
        return all.some((item) => toBool(item));
      }
      if (name === 'ROUND') {
        const val = num(args[0] ?? 0);
        const digits = Math.max(0, Math.min(10, Math.round(num(args[1] ?? 0))));
        const factor = Math.pow(10, digits);
        return Math.round(val * factor) / factor;
      }
      if (name === 'ABS') {
        const v = args[0] ?? 0;
        return Array.isArray(v) ? v.map((x) => Math.abs(num(x))) : Math.abs(num(v));
      }
      if (name === 'TODAY') {
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
      }
      if (name === 'SUM') {
        const all = flatten(args);
        let total = 0;
        for (let i = 0; i < all.length; i++) total += num(all[i]);
        return total;
      }
      if (name === 'AVERAGE') {
        const all = flatten(args);
        let total = 0;
        let count = 0;
        for (let i = 0; i < all.length; i++) {
          const item = all[i];
          if (item === '' || item === null || item === undefined) continue;
          const parsed = typeof item === 'number' ? item : parseStrictNumeric(item);
          if (parsed !== null) {
            total += parsed;
            count++;
          }
        }
        return count > 0 ? total / count : 0;
      }
      if (name === 'COUNT') {
        const all = flatten(args);
        let count = 0;
        for (let i = 0; i < all.length; i++) {
          const item = all[i];
          if (typeof item === 'number' || parseStrictNumeric(item) !== null) count++;
        }
        return count;
      }
      if (name === 'MIN') {
        const nums = flatten(args)
          .map((item) => (typeof item === 'number' ? item : parseStrictNumeric(item)))
          .filter((x): x is number => x !== null);
        return nums.length > 0 ? Math.min(...nums) : 0;
      }
      if (name === 'MAX') {
        const nums = flatten(args)
          .map((item) => (typeof item === 'number' ? item : parseStrictNumeric(item)))
          .filter((x): x is number => x !== null);
        return nums.length > 0 ? Math.max(...nums) : 0;
      }
      if (name === 'COUNTIF') {
        const vals = flatten(args[0] ?? []);
        let count = 0;
        for (let i = 0; i < vals.length; i++) {
          if (criteria(vals[i], args[1])) count++;
        }
        return count;
      }
      if (name === 'SUMIF') {
        const tests = flatten(args[0] ?? []);
        const sums = flatten(args[2] ?? args[0] ?? []);
        let total = 0;
        for (let i = 0; i < tests.length; i++) {
          if (criteria(tests[i], args[1])) {
            total += num(sums[i]);
          }
        }
        return total;
      }
      if (name === 'SUMIFS') {
        const sums = flatten(args[0] ?? []);
        let total = 0;
        const critRanges: unknown[][] = [];
        const critVals: unknown[] = [];
        for (let j = 1; j + 1 < args.length; j += 2) {
          critRanges.push(flatten(args[j] ?? []));
          critVals.push(args[j + 1]);
        }
        for (let i = 0; i < sums.length; i++) {
          let matched = true;
          for (let k = 0; k < critRanges.length; k++) {
            if (!criteria(critRanges[k][i], critVals[k])) {
              matched = false;
              break;
            }
          }
          if (matched) total += num(sums[i]);
        }
        return total;
      }
      if (name === 'FILTER') {
        const data = flatten(args[0] ?? []);
        const include = flatten(args[1] ?? []);
        const matched: unknown[] = [];
        for (let i = 0; i < data.length; i++) {
          if (toBool(include[i])) {
            const val = data[i];
            if (val !== undefined && val !== null && val !== '') {
              matched.push(val);
            }
          }
        }
        if (matched.length > 0) return matched;
        return args[2] !== undefined ? String(args[2]) : '';
      }
      return 0;
    }
    return 0;
  };

  const range = (): unknown => {
    const startPos = pos;
    const first = primary();
    if (peek() !== ':') return first;
    pop(); // consume ':'
    const end = pop();
    const startRaw = tokens[startPos]?.trim() || '';

    const aCell = startRaw.match(/^\$?([A-Z]+)\$?(\d+)$/i);
    const bCell = end.match(/^\$?([A-Z]+)\$?(\d+)$/i);
    if (aCell && bCell) {
      const r1 = Math.min(Number(aCell[2]), Number(bCell[2]));
      const r2 = Math.max(Number(aCell[2]), Number(bCell[2]));
      const c1 = Math.min(lettersToColIndex(aCell[1]), lettersToColIndex(bCell[1]));
      const c2 = Math.max(lettersToColIndex(aCell[1]), lettersToColIndex(bCell[1]));
      const rangeKey = `${c1}:${r1}:${c2}:${r2}`;
      const cachedRange = cache.ranges.get(rangeKey);
      if (cachedRange) return cachedRange;

      const out: unknown[] = [];
      const clampedR2 = Math.min(rows.length, r2);
      for (let r = Math.max(1, r1); r <= clampedR2; r++) {
        for (let c = c1; c <= c2; c++) {
          const col = colMap.get(colIndexToLetters(c));
          out.push(col ? resolveCellAt(r - 1, col) : '');
        }
      }
      cache.ranges.set(rangeKey, out);
      return out;
    }

    // Whole column range e.g. A:A or $A:$B
    const aCol = startRaw.match(/^\$?([A-Z]+)$/i);
    const bCol = end.match(/^\$?([A-Z]+)$/i);
    if (aCol && bCol) {
      const c1 = Math.min(lettersToColIndex(aCol[1]), lettersToColIndex(bCol[1]));
      const c2 = Math.max(lettersToColIndex(aCol[1]), lettersToColIndex(bCol[1]));
      const rangeKey = `COL:${c1}:${c2}`;
      const cachedRange = cache.ranges.get(rangeKey);
      if (cachedRange) return cachedRange;

      const out: unknown[] = [];
      for (let r = 0; r < rows.length; r++) {
        for (let c = c1; c <= c2; c++) {
          const col = colMap.get(colIndexToLetters(c));
          out.push(col ? resolveCellAt(r, col) : '');
        }
      }
      cache.ranges.set(rangeKey, out);
      return out;
    }

    return first;
  };

  const postfix = (): unknown => {
    let v = range();
    while (peek() === '%') {
      pop();
      v = Array.isArray(v) ? v.map((x) => num(x) / 100) : num(v) / 100;
    }
    return v;
  };

  const unary = (): unknown => {
    const t = peek();
    if (t === '-' || t === '+') {
      pop();
      const v = unary();
      return t === '-'
        ? Array.isArray(v)
          ? v.map((x) => -num(x))
          : -num(v)
        : v;
    }
    return postfix();
  };

  const power = (): unknown => {
    let v = unary();
    while (peek() === '^') {
      pop();
      const rhs = unary();
      v = applyBinaryScalarOrArray(v, rhs, (x, y) => Math.pow(num(x), num(y)));
    }
    return v;
  };

  const product = (): unknown => {
    let v = power();
    while (peek() === '*' || peek() === '/') {
      const op = pop();
      const rhs = power();
      v = applyBinaryScalarOrArray(v, rhs, (x, y) => {
        const bNum = num(y);
        return op === '*' ? num(x) * bNum : bNum !== 0 ? num(x) / bNum : 0;
      });
    }
    return v;
  };

  const sum = (): unknown => {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const op = pop();
      const rhs = product();
      v = applyBinaryScalarOrArray(v, rhs, (x, y) =>
        op === '+' ? num(x) + num(y) : num(x) - num(y),
      );
    }
    return v;
  };

  const compare = (): unknown => {
    const a = sum();
    const op = peek();
    if (['=', '<>', '>', '<', '>=', '<='].includes(op)) {
      pop();
      const b = sum();
      const test = (left: unknown, right: unknown): boolean => {
        const lBlank = left === '' || left === null || left === undefined;
        const rBlank = right === '' || right === null || right === undefined;
        if (!lBlank && !rBlank) {
          const lDate = parseComparableFormulaDate(left);
          const rDate = parseComparableFormulaDate(right);
          if (lDate && rDate) {
            const cmpDate = compareComparableDates(lDate, rDate, op);
            if (cmpDate !== null) return cmpDate;
          }
        }
        if (op === '=') {
          if (lBlank && rBlank) return true;
          if (lBlank || rBlank) return false;
          if (String(left).trim().toLowerCase() === String(right).trim().toLowerCase()) return true;
          const nl = parseStrictNumeric(left);
          const nr = parseStrictNumeric(right);
          return nl !== null && nr !== null && nl === nr;
        }
        if (op === '<>') {
          if (lBlank && rBlank) return false;
          if (lBlank || rBlank) return true;
          if (String(left).trim().toLowerCase() === String(right).trim().toLowerCase()) return false;
          const nl = parseStrictNumeric(left);
          const nr = parseStrictNumeric(right);
          return !(nl !== null && nr !== null && nl === nr);
        }
        return op === '>'
          ? num(left) > num(right)
          : op === '<'
          ? num(left) < num(right)
          : op === '>='
          ? num(left) >= num(right)
          : num(left) <= num(right);
      };
      return applyBinaryScalarOrArray(a, b, test);
    }
    return a;
  };

  try {
    const v = compare();
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return 0;
      const clean = Math.round(v * 1e10) / 1e10;
      return clean === 0 ? 0 : clean;
    }
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    return v === undefined || v === null ? '' : String(v);
  } catch {
    return rawExpr;
  }
}

interface ShiftFormulaOptions {
  advanceFilterDates?: boolean;
  filterDayOffset?: number;
}

function splitQuotedFilterDateLiteral(innerText: string): { prefix: string; date: ParsedSeriesDate; suffix: string } | null {
  const mOp = innerText.match(/^(\s*(?:>=|<=|<>|!=|>|<|=)?\s*)(.+?)(\s*)$/);
  if (!mOp) return null;
  const parsed = parseSeriesDate(mOp[2]);
  if (!parsed) return null;
  return { prefix: mOp[1], date: parsed, suffix: mOp[3] };
}

function walkFilterFormulaArgs(
  formula: string,
  onQuotedLit: ((lit: string, quote: string) => string) | null,
  onUnquotedSeg: ((seg: string) => string) | null,
): string {
  let out = '';
  let i = 0;
  const len = formula.length;
  const parenStack: boolean[] = [];
  const isInFilterFn = () => parenStack.some(Boolean);
  let quote = '';
  let inBrace = false;
  let buf = '';
  const flushBuf = () => {
    if (!buf) return;
    out += isInFilterFn() && onUnquotedSeg ? onUnquotedSeg(buf) : buf;
    buf = '';
  };

  while (i < len) {
    const ch = formula.charAt(i);
    if (quote) {
      const qStart = i - 1;
      while (i < len) {
        const qCh = formula.charAt(i);
        if (qCh === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (qCh === quote) {
          i++;
          break;
        }
        i++;
      }
      const fullLit = formula.slice(qStart, i);
      out += isInFilterFn() && onQuotedLit ? onQuotedLit(fullLit, quote) : fullLit;
      quote = '';
      continue;
    }
    if (inBrace) {
      out += ch;
      if (ch === '}') inBrace = false;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushBuf();
      quote = ch;
      i++;
      continue;
    }
    if (ch === '{') {
      flushBuf();
      inBrace = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '(') {
      const mFn = buf.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/);
      const fnUp = mFn ? mFn[1].toUpperCase() : '';
      const isFilt =
        fnUp === 'SUMIF' ||
        fnUp === 'SUMIFS' ||
        fnUp === 'COUNTIF' ||
        fnUp === 'COUNTIFS' ||
        fnUp === 'FILTER';
      flushBuf();
      parenStack.push(isFilt);
      out += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      flushBuf();
      if (parenStack.length > 0) parenStack.pop();
      out += ch;
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  flushBuf();
  return out;
}

function extractFilterFormulaDates(formula: string): ParsedSeriesDate[] {
  const dates: ParsedSeriesDate[] = [];
  if (!formula || !formula.trim().startsWith('=')) return dates;
  if (!/\b(?:SUMIF|SUMIFS|COUNTIF|COUNTIFS|FILTER)\s*\(/i.test(formula)) return dates;
  walkFilterFormulaArgs(
    formula,
    (lit, q) => {
      if (lit.length >= 2 && lit.endsWith(q)) {
        const sp = splitQuotedFilterDateLiteral(lit.slice(1, -1));
        if (sp) dates.push(sp.date);
      }
      return lit;
    },
    (seg) => {
      seg.replace(
        /(^|[^0-9])(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})(?![0-9])/g,
        (_m, _pre: string, tok: string) => {
          const d = parseSeriesDate(tok);
          if (d) dates.push(d);
          return _m;
        },
      );
      return seg;
    },
  );
  return dates;
}

function shiftFilterFormulaDates(formula: string, dayOffset: number): string {
  const off = Math.round(dayOffset);
  if (!formula || !off || !formula.trim().startsWith('=')) return formula;
  if (!/\b(?:SUMIF|SUMIFS|COUNTIF|COUNTIFS|FILTER)\s*\(/i.test(formula)) return formula;
  return walkFilterFormulaArgs(
    formula,
    (lit, q) => {
      if (lit.length < 2 || !lit.endsWith(q)) return lit;
      const sp = splitQuotedFilterDateLiteral(lit.slice(1, -1));
      if (!sp) return lit;
      return `${q}${sp.prefix}${formatSeriesDate(sp.date, off)}${sp.suffix}${q}`;
    },
    (seg) =>
      seg.replace(
        /(^|[^0-9])(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})(?![0-9])/g,
        (_m, pre: string, tok: string) => {
          const d = parseSeriesDate(tok);
          if (!d) return _m;
          return `${pre}${formatSeriesDate(d, off)}`;
        },
      ),
  );
}

function shiftFormulaReferences(
  formula: string,
  rowDelta: number,
  colDelta: number,
  options?: ShiftFormulaOptions,
): string {
  // Split out string literals "..." and {Column Name} tokens so text inside quotes/braces never shifts.
  let nextFormula = formula;
  if (rowDelta !== 0 || colDelta !== 0) {
    const segments = formula.match(/"(?:[^"]|"")*"|'(?:[^'\\]|\\.)*'|\{[^}]+\}|[^"'{]+/g) || [formula];
    nextFormula = segments
      .map((seg) => {
        if (seg.startsWith('"') || seg.startsWith("'") || seg.startsWith('{')) return seg;
        let next = seg.replace(
          /(^|[^A-Za-z0-9_$])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/gi,
          (_m, prefix: string, colLock: string, letters: string, rowLock: string, rowStr: string) => {
            const colNum = lettersToColIndex(letters);
            const nextColNum = colLock ? colNum : Math.max(1, colNum + colDelta);
            const nextRowNum = rowLock ? Number(rowStr) : Math.max(1, Number(rowStr) + rowDelta);
            const nextLetters = colIndexToLetters(nextColNum);
            return `${prefix}${colLock}${nextLetters}${rowLock}${nextRowNum}`;
          },
        );
        if (colDelta !== 0) {
          next = next.replace(
            /(^|[^A-Za-z0-9_$])(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})(?![A-Za-z0-9_(\d])/gi,
            (_m, prefix: string, l1: string, c1: string, l2: string, c2: string) => {
              const nc1 = l1 ? lettersToColIndex(c1) : Math.max(1, lettersToColIndex(c1) + colDelta);
              const nc2 = l2 ? lettersToColIndex(c2) : Math.max(1, lettersToColIndex(c2) + colDelta);
              return `${prefix}${l1}${colIndexToLetters(nc1)}:${l2}${colIndexToLetters(nc2)}`;
            },
          );
        }
        return next;
      })
      .join('');
  }
  if (options?.advanceFilterDates) {
    const dayOffset =
      options.filterDayOffset !== undefined
        ? options.filterDayOffset
        : rowDelta !== 0
          ? rowDelta
          : colDelta;
    if (dayOffset) {
      nextFormula = shiftFilterFormulaDates(nextFormula, dayOffset);
    }
  }
  return nextFormula;
}

interface ParsedNumericSumifCriteria {
  leadingWs: string;
  trailingWs: string;
  quote: '"' | "'" | '';
  opPrefix: string;
  numVal: number;
}

interface SumifArgSpan {
  start: number;
  end: number;
  text: string;
}

interface TopLevelSumifCall {
  fnStart: number;
  closeParen: number;
  args: SumifArgSpan[];
}

interface AdaptedSumifEntry {
  call: TopLevelSumifCall;
  parsedCrit: ParsedNumericSumifCriteria;
  matchedColIdx: number;
}

function parseNumericSumifCriteria(rawArg: string): ParsedNumericSumifCriteria | null {
  const mWs = rawArg.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const leadingWs = mWs ? mWs[1] : '';
  const core = mWs ? mWs[2] : rawArg.trim();
  const trailingWs = mWs ? mWs[3] : '';
  if (!core) return null;

  let quote: '"' | "'" | '' = '';
  let inner = core;
  if (
    (core.startsWith('"') && core.endsWith('"') && core.length >= 2) ||
    (core.startsWith("'") && core.endsWith("'") && core.length >= 2)
  ) {
    quote = core.charAt(0) as '"' | "'";
    inner = core.slice(1, -1).trim();
  }

  let opPrefix = '';
  let numToken = inner;
  const mOp = inner.match(/^(>=|<=|<>|!=|>|<|=)\s*(.+)$/);
  if (mOp) {
    opPrefix = mOp[1];
    numToken = mOp[2].trim();
  }

  // Strictly match plain hardcoded numbers only (never cell refs, {Col}, dates, or expressions)
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(numToken)) return null;
  const numVal = Number(numToken.replace(/,/g, ''));
  if (!Number.isFinite(numVal)) return null;

  return { leadingWs, trailingWs, quote, opPrefix, numVal };
}

function formatAdaptedSumifCriteria(
  parsed: ParsedNumericSumifCriteria,
  nextNum: number,
): string {
  const clean = Math.round(nextNum * 1e10) / 1e10;
  const normalized = clean === 0 ? 0 : clean;
  return `${parsed.leadingWs}${parsed.quote}${parsed.opPrefix}${String(normalized)}${parsed.quote}${parsed.trailingWs}`;
}

function findTopLevelSumifCalls(formula: string): TopLevelSumifCall[] {
  const calls: TopLevelSumifCall[] = [];
  const len = formula.length;
  let i = 0;
  let quote = '';
  let inBrace = false;

  while (i < len) {
    const ch = formula.charAt(i);
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (inBrace) {
      if (ch === '}') inBrace = false;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '{') {
      inBrace = true;
      i++;
      continue;
    }

    const prevCh = i > 0 ? formula.charAt(i - 1) : '';
    if (i === 0 || !/[A-Za-z0-9_$]/.test(prevCh)) {
      const mSumif = formula.slice(i).match(/^SUMIF\s*\(/i);
      if (mSumif) {
        const fnStart = i;
        const openParen = i + mSumif[0].length - 1;
        let scan = openParen + 1;
        let argStart = scan;
        let pDepth = 1;
        let bDepth = 0;
        let innerBrace = false;
        let innerQuote = '';
        const args: SumifArgSpan[] = [];
        let closeParen = -1;

        while (scan < len) {
          const sc = formula.charAt(scan);
          if (innerQuote) {
            if (sc === '\\' && scan + 1 < len) {
              scan += 2;
              continue;
            }
            if (sc === innerQuote) innerQuote = '';
            scan++;
            continue;
          }
          if (innerBrace) {
            if (sc === '}') innerBrace = false;
            scan++;
            continue;
          }
          if (sc === '"' || sc === "'") {
            innerQuote = sc;
            scan++;
            continue;
          }
          if (sc === '{') {
            innerBrace = true;
            scan++;
            continue;
          }
          if (sc === '(') pDepth++;
          else if (sc === ')') {
            pDepth--;
            if (pDepth === 0) {
              args.push({
                start: argStart,
                end: scan,
                text: formula.slice(argStart, scan),
              });
              closeParen = scan;
              break;
            }
          } else if (sc === '[') {
            bDepth++;
          } else if (sc === ']') {
            bDepth = Math.max(0, bDepth - 1);
          } else if (sc === ',' && pDepth === 1 && bDepth === 0) {
            args.push({
              start: argStart,
              end: scan,
              text: formula.slice(argStart, scan),
            });
            argStart = scan + 1;
          }
          scan++;
        }

        if (closeParen > openParen) {
          calls.push({ fnStart, closeParen, args });
          i = closeParen + 1;
          continue;
        }
      }
    }
    i++;
  }

  return calls;
}

function resolveCellNumericValueForFill(
  row: BotRow | undefined,
  col: ColumnDef | undefined,
  columns: ColumnDef[],
  rows: BotRow[],
  rowIdx: number,
): number | null {
  if (!row || !col) return null;
  const raw = row[col.id];
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string' && raw.trim().startsWith('=')) {
    const evalRes = evaluateSimpleFormula(raw, row, columns, rows, rowIdx);
    if (typeof evalRes === 'number') {
      return Number.isFinite(evalRes) ? evalRes : null;
    }
    return parseStrictNumeric(evalRes);
  }
  return parseStrictNumeric(raw);
}

function findRowPriceMatchColForSumifCriteria(
  sourceRowIdx: number,
  sourceColIdx: number,
  critNum: number,
  columns: ColumnDef[],
  rows: BotRow[],
  targetRowIndices?: number[],
): number {
  const sourceRow = rows[sourceRowIdx];
  if (!sourceRow || columns.length < 2) return -1;

  const isPriceColName = (name: string | undefined) =>
    /waga|wagaa|yewaga|ዋጋ|price|unit[_\s-]*price|rate|cost/i.test(String(name || '').trim());

  const matchedCols: Array<{
    colIdx: number;
    variesInTargets: boolean;
    hasNumericInTargets: boolean;
    isPrice: boolean;
    isAdjacent: boolean;
    dist: number;
  }> = [];

  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    if (colIdx === sourceColIdx) continue;
    const cellNum = resolveCellNumericValueForFill(
      sourceRow,
      columns[colIdx],
      columns,
      rows,
      sourceRowIdx,
    );
    if (cellNum === null || Math.abs(cellNum - critNum) >= 1e-9) continue;

    let variesInTargets = false;
    let hasNumericInTargets = false;
    if (targetRowIndices && targetRowIndices.length > 0) {
      for (let t = 0; t < targetRowIndices.length; t++) {
        const tIdx = targetRowIndices[t];
        if (tIdx === sourceRowIdx) continue;
        const tNum = resolveCellNumericValueForFill(
          rows[tIdx],
          columns[colIdx],
          columns,
          rows,
          tIdx,
        );
        if (tNum !== null) {
          hasNumericInTargets = true;
          if (Math.abs(tNum - critNum) >= 1e-9) {
            variesInTargets = true;
            break;
          }
        }
      }
    }

    const dist = Math.abs(colIdx - sourceColIdx);
    matchedCols.push({
      colIdx,
      variesInTargets,
      hasNumericInTargets,
      isPrice: isPriceColName(columns[colIdx]?.name),
      isAdjacent: dist === 1,
      dist,
    });
  }

  if (matchedCols.length === 0) return -1;

  matchedCols.sort((a, b) => {
    if (a.variesInTargets !== b.variesInTargets) return a.variesInTargets ? -1 : 1;
    if (a.isPrice !== b.isPrice) return a.isPrice ? -1 : 1;
    if (a.hasNumericInTargets !== b.hasNumericInTargets) return a.hasNumericInTargets ? -1 : 1;
    if (a.isAdjacent !== b.isAdjacent) return a.isAdjacent ? -1 : 1;
    if (a.dist !== b.dist) return a.dist - b.dist;
    return a.colIdx - b.colIdx;
  });

  return matchedCols[0].colIdx;
}

function buildAdaptedSumifPlan(
  sourceVal: string,
  sourceRowIdx: number,
  sourceColIdx: number,
  columns: ColumnDef[],
  rows: BotRow[],
  targetRowIndices?: number[],
): AdaptedSumifEntry[] {
  if (!sourceVal || !sourceVal.trim().startsWith('=') || !/\bSUMIF\s*\(/i.test(sourceVal)) {
    return [];
  }
  const calls = findTopLevelSumifCalls(sourceVal);
  const plan: AdaptedSumifEntry[] = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    if (call.args.length < 2) continue;
    const parsedCrit = parseNumericSumifCriteria(call.args[1].text);
    if (!parsedCrit) continue;
    const matchedColIdx = findRowPriceMatchColForSumifCriteria(
      sourceRowIdx,
      sourceColIdx,
      parsedCrit.numVal,
      columns,
      rows,
      targetRowIndices,
    );
    if (matchedColIdx >= 0) {
      plan.push({ call, parsedCrit, matchedColIdx });
    }
  }
  return plan;
}

function applyAdaptedSumifPlan(
  sourceVal: string,
  plan: AdaptedSumifEntry[],
  targetRowIdx: number,
  rowDelta: number,
  colDelta: number,
  filterDayOffset: number,
  columns: ColumnDef[],
  rows: BotRow[],
): string {
  const targetRow = rows[targetRowIdx];
  let out = '';
  let cursor = 0;

  for (let i = 0; i < plan.length; i++) {
    const entry = plan[i];
    const { call, parsedCrit, matchedColIdx } = entry;

    if (call.fnStart > cursor) {
      out += shiftFormulaReferences(sourceVal.slice(cursor, call.fnStart), rowDelta, colDelta, {
        advanceFilterDates: true,
        filterDayOffset,
      });
    }

    // Emit "SUMIF(" prefix verbatim
    out += sourceVal.slice(call.fnStart, call.args[0].start);

    for (let a = 0; a < call.args.length; a++) {
      if (a > 0) {
        out += sourceVal.slice(call.args[a - 1].end, call.args[a].start);
      }
      const arg = call.args[a];
      if (a === 1) {
        const shiftedColIdx = colDelta === 0 ? matchedColIdx : matchedColIdx + colDelta;
        const useColIdx =
          shiftedColIdx >= 0 && shiftedColIdx < columns.length ? shiftedColIdx : matchedColIdx;
        const nextPrice = resolveCellNumericValueForFill(
          targetRow,
          columns[useColIdx],
          columns,
          rows,
          targetRowIdx,
        );
        out += nextPrice !== null ? formatAdaptedSumifCriteria(parsedCrit, nextPrice) : arg.text;
      } else {
        // Preserve range bounds (e.g. [442:523], $A$442:$A$523, A442:A523) on row fill
        out += colDelta !== 0 ? shiftFormulaReferences(arg.text, 0, colDelta) : arg.text;
      }
    }

    out += sourceVal.slice(call.args[call.args.length - 1].end, call.closeParen + 1);
    cursor = call.closeParen + 1;
  }

  if (cursor < sourceVal.length) {
    out += shiftFormulaReferences(sourceVal.slice(cursor), rowDelta, colDelta, {
      advanceFilterDates: true,
      filterDayOffset,
    });
  }

  return out;
}

interface ParsedSeriesNumber {
  value: number;
  isNumericType: boolean;
  decimals: number;
  zeroPadWidth: number;
}

interface ParsedSeriesDate {
  order: 'dmy' | 'ymd';
  sep: '/' | '-';
  padDay: boolean;
  padMonth: boolean;
  timeSuffix: string;
  utcMs: number;
}

function parseSeriesNumber(raw: unknown): ParsedSeriesNumber | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const str = String(raw);
    const dotIdx = str.indexOf('.');
    return {
      value: raw,
      isNumericType: true,
      decimals: dotIdx >= 0 ? str.length - dotIdx - 1 : 0,
      zeroPadWidth: 0,
    };
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\u00A0/g, ' ').trim();
  if (!trimmed || trimmed.startsWith('=')) return null;
  const m = trimmed.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const intPart = m[2];
  const fracPart = m[3] || '';
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  const zeroPadWidth = !fracPart && !m[1] && intPart.length > 1 && intPart.startsWith('0')
    ? intPart.length
    : 0;
  return {
    value: n,
    isNumericType: false,
    decimals: fracPart.length,
    zeroPadWidth,
  };
}

function formatSeriesNumber(
  val: number,
  template: ParsedSeriesNumber,
  stepDecimals: number,
  targetIsNumericCol: boolean,
): string | number {
  const clean = Math.round(val * 1e10) / 1e10;
  const normalized = clean === 0 ? 0 : clean;
  if (template.isNumericType || targetIsNumericCol) {
    return normalized;
  }
  if (template.zeroPadWidth > 0 && Number.isInteger(normalized) && normalized >= 0) {
    return String(normalized).padStart(template.zeroPadWidth, '0');
  }
  const dec = Math.max(template.decimals, stepDecimals);
  if (dec > 0) {
    return normalized.toFixed(dec);
  }
  return String(normalized);
}

function parseSeriesDate(raw: unknown): ParsedSeriesDate | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\u00A0/g, ' ').trim();
  if (!trimmed || trimmed.startsWith('=')) return null;

  const dmyMatch = trimmed.match(
    /^(\d{1,2})([\/\-])(\d{1,2})\2(\d{4})((?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?)?)$/,
  );
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const sep = dmyMatch[2] as '/' | '-';
    const month = Number(dmyMatch[3]);
    const year = Number(dmyMatch[4]);
    const utcMs = Date.UTC(year, month - 1, day);
    const check = new Date(utcMs);
    if (
      check.getUTCFullYear() === year &&
      check.getUTCMonth() === month - 1 &&
      check.getUTCDate() === day
    ) {
      return {
        order: 'dmy',
        sep,
        padDay: dmyMatch[1].length >= 2,
        padMonth: dmyMatch[3].length >= 2,
        timeSuffix: dmyMatch[5] || '',
        utcMs,
      };
    }
    return null;
  }

  const ymdMatch = trimmed.match(
    /^(\d{4})([\/\-])(\d{1,2})\2(\d{1,2})((?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?)?)$/,
  );
  if (ymdMatch) {
    const year = Number(ymdMatch[1]);
    const sep = ymdMatch[2] as '/' | '-';
    const month = Number(ymdMatch[3]);
    const day = Number(ymdMatch[4]);
    const utcMs = Date.UTC(year, month - 1, day);
    const check = new Date(utcMs);
    if (
      check.getUTCFullYear() === year &&
      check.getUTCMonth() === month - 1 &&
      check.getUTCDate() === day
    ) {
      return {
        order: 'ymd',
        sep,
        padDay: ymdMatch[4].length >= 2,
        padMonth: ymdMatch[3].length >= 2,
        timeSuffix: ymdMatch[5] || '',
        utcMs,
      };
    }
  }
  return null;
}

function formatSeriesDate(template: ParsedSeriesDate, dayOffset: number): string {
  const dt = new Date(template.utcMs + Math.round(dayOffset) * 86400000);
  const y = String(dt.getUTCFullYear());
  const mRaw = String(dt.getUTCMonth() + 1);
  const dRaw = String(dt.getUTCDate());
  const m = template.padMonth ? mRaw.padStart(2, '0') : mRaw;
  const d = template.padDay ? dRaw.padStart(2, '0') : dRaw;
  const datePart =
    template.order === 'dmy'
      ? `${d}${template.sep}${m}${template.sep}${y}`
      : `${y}${template.sep}${m}${template.sep}${d}`;
  return template.timeSuffix ? `${datePart}${template.timeSuffix}` : datePart;
}

interface ComparableFormulaDate {
  sortKey: number;
  calTag: string;
}

function parseComparableFormulaDate(raw: unknown): ComparableFormulaDate | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || s.startsWith('=')) return null;
  let calTag = '';
  if (/\b(?:EC|E\.C\.)\b/i.test(s) || /ዓ\.?ም|ዓ\/ም/.test(s)) calTag = 'ec';
  else if (/\b(?:GC|G\.C\.)\b/i.test(s)) calTag = 'gc';
  const cleaned = s.replace(/\b(?:EC|E\.C\.|GC|G\.C\.)\b/ig, '').replace(/ዓ\.?ም|ዓ\/ም/g, '').trim();
  const parsed = parseSeriesDate(cleaned);
  if (parsed) {
    const dt = new Date(parsed.utcMs);
    return {
      sortKey: dt.getUTCFullYear() * 10000 + (dt.getUTCMonth() + 1) * 100 + dt.getUTCDate(),
      calTag,
    };
  }
  const mDmyEc = cleaned.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?)?$/i);
  if (mDmyEc) {
    const ed = Number(mDmyEc[1]);
    const emo = Number(mDmyEc[2]);
    const eyr = Number(mDmyEc[3]);
    if (eyr >= 1900 && eyr <= 2999 && ((emo >= 1 && emo <= 12 && ed >= 1 && ed <= 30) || (emo === 13 && ed >= 1 && ed <= 6))) {
      return { sortKey: eyr * 10000 + emo * 100 + ed, calTag: calTag || 'ec' };
    }
  }
  const mYmdEc = cleaned.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?)?$/i);
  if (mYmdEc) {
    const eyr2 = Number(mYmdEc[1]);
    const emo2 = Number(mYmdEc[2]);
    const ed2 = Number(mYmdEc[3]);
    if (eyr2 >= 1900 && eyr2 <= 2999 && ((emo2 >= 1 && emo2 <= 12 && ed2 >= 1 && ed2 <= 30) || (emo2 === 13 && ed2 >= 1 && ed2 <= 6))) {
      return { sortKey: eyr2 * 10000 + emo2 * 100 + ed2, calTag: calTag || 'ec' };
    }
  }
  return null;
}

function compareComparableDates(
  a: ComparableFormulaDate,
  b: ComparableFormulaDate,
  op: string,
): boolean | null {
  if (a.calTag && b.calTag && a.calTag !== b.calTag) {
    if (op === '<>' || op === '!=') return true;
    if (op === '=' || op === '') return false;
  }
  if (op === '>') return a.sortKey > b.sortKey;
  if (op === '>=') return a.sortKey >= b.sortKey;
  if (op === '<') return a.sortKey < b.sortKey;
  if (op === '<=') return a.sortKey <= b.sortKey;
  if (op === '<>' || op === '!=') return a.sortKey !== b.sortKey;
  return a.sortKey === b.sortKey;
}

function countDecimalPlaces(n: number): number {
  const s = String(Math.round(n * 1e10) / 1e10);
  const dot = s.indexOf('.');
  return dot >= 0 ? s.length - dot - 1 : 0;
}

function formatPreparedCellValue(
  val: unknown,
  meta: PreparedColumnMeta,
  row?: BotRow,
  columns?: ColumnDef[],
  rows?: BotRow[],
  rowIndex?: number,
): string {
  if (val === undefined || val === null || val === '') return '—';

  const isFormulaExpr = typeof val === 'string' && val.trim().startsWith('=');
  let resolvedVal: unknown = val;
  if (isFormulaExpr && row && columns) {
    resolvedVal = evaluateSimpleFormula(val, row, columns, rows, rowIndex);
    if (resolvedVal === '' || resolvedVal === null || resolvedVal === undefined) {
      return '';
    }
  }

  if (meta.isNumeric || (meta.isFormula && typeof resolvedVal === 'number')) {
    const num =
      typeof resolvedVal === 'number'
        ? resolvedVal
        : parseStrictNumeric(resolvedVal);
    if (num === null || Number.isNaN(num)) return String(resolvedVal);

    const formattedNumber = meta.col.thousandSeparator
      ? num.toLocaleString('en-US', {
          minimumFractionDigits: meta.decimals,
          maximumFractionDigits: meta.decimals,
        })
      : num.toFixed(meta.decimals);

    return `${meta.symbol}${formattedNumber}`;
  }

  return String(resolvedVal);
}

function computeAllColumnSums(
  rows: BotRow[],
  numericCols: ColumnDef[],
  allColumns: ColumnDef[],
): Record<string, number> {
  const sums: Record<string, number> = {};
  for (let c = 0; c < numericCols.length; c++) {
    sums[numericCols[c].id] = 0;
  }
  if (numericCols.length === 0 || rows.length === 0) return sums;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < numericCols.length; c++) {
      const colId = numericCols[c].id;
      const raw = row[colId];
      if (raw === undefined || raw === null || raw === '') continue;
      let val: number;
      if (typeof raw === 'string' && raw.trim().startsWith('=')) {
        const evaluated = evaluateSimpleFormula(raw, row, allColumns, rows, r);
        val = typeof evaluated === 'number' ? evaluated : parseNumericValue(evaluated);
      } else {
        val = parseNumericValue(raw);
      }
      if (!Number.isNaN(val) && Number.isFinite(val)) {
        sums[colId] += val;
      }
    }
  }
  return sums;
}

function hasAnyFormulaInRows(rows: BotRow[], cols: ColumnDef[]): boolean {
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < cols.length; c++) {
      const v = row[cols[c].id];
      if (typeof v === 'string' && v.trim().startsWith('=')) return true;
    }
  }
  return false;
}

interface ParsedSheetData {
  name: string;
  grid: string[][];
  colCount: number;
  rowCount: number;
  formulaCount: number;
}

interface ParsedWorkbookData {
  fileName: string;
  fileType: 'xlsx' | 'csv' | 'tsv' | 'xls';
  sheets: ParsedSheetData[];
}

interface GlobalXlsxSheetCell {
  t?: string;
  v?: unknown;
  w?: string;
  f?: string;
  z?: string;
}

interface GlobalXlsxWorkbook {
  SheetNames: string[];
  Sheets: Record<string, Record<string, unknown>>;
  Workbook?: { WBProps?: { date1904?: boolean } };
}

interface GlobalXlsxLib {
  read: (data: Uint8Array, opts?: Record<string, unknown>) => GlobalXlsxWorkbook;
  utils: {
    decode_range: (ref: string) => { s: { r: number; c: number }; e: { r: number; c: number } };
    encode_cell: (addr: { r: number; c: number }) => string;
  };
}

const BUILTIN_DATE_FMT_IDS = new Set<number>([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function getXmlChildrenByLocalName(parent: Element | Document, localName: string): Element[] {
  const out: Element[] = [];
  const children = parent.childNodes;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.localName === localName) out.push(el);
    }
  }
  return out;
}

function getFirstXmlChildByLocalName(parent: Element | Document, localName: string): Element | null {
  const children = parent.childNodes;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.localName === localName) return el;
    }
  }
  return null;
}

function parseXmlBytes(bytes: Uint8Array): Document {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const xmlText = decoder.decode(bytes);
  return new DOMParser().parseFromString(xmlText, 'application/xml');
}

function extractXmlPreservedText(container: Element): string {
  // Rich text runs (<r><t>...</t></r>) or direct <t> elements; skip phonetic <rPh> nodes
  const directT = getFirstXmlChildByLocalName(container, 't');
  if (directT) {
    return directT.textContent ?? '';
  }
  const runs = getXmlChildrenByLocalName(container, 'r');
  if (runs.length > 0) {
    let out = '';
    for (let i = 0; i < runs.length; i++) {
      const tNode = getFirstXmlChildByLocalName(runs[i], 't');
      if (tNode && tNode.textContent !== null) {
        out += tNode.textContent;
      }
    }
    return out;
  }
  return '';
}

function isExcelDateNumFmt(numFmtId: number, formatCode?: string): boolean {
  if (BUILTIN_DATE_FMT_IDS.has(numFmtId)) return true;
  if (!formatCode) return false;
  // Strip quoted literals, escaped chars, and bracketed locale/color tokens before inspecting
  const cleaned = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/_.?/g, '')
    .trim();
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  if (lower === 'general' || lower === '@') return false;
  // Must contain at least one date/time token and not just numeric placeholders
  return /[ydhs]|m{2,}|m[\/\-:]|[\/\-:]m/.test(lower);
}

function formatExcelSerialDate(
  serial: number,
  date1904: boolean,
  formatCode?: string,
  numFmtId?: number,
): string {
  if (!Number.isFinite(serial)) return String(serial);
  const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
  const isTimeOnly =
    serial >= 0 &&
    serial < 1 &&
    ((numFmtId !== undefined && numFmtId >= 18 && numFmtId <= 21) ||
      (numFmtId !== undefined && numFmtId >= 45 && numFmtId <= 47) ||
      (Boolean(formatCode) && !/[yd]/i.test(formatCode!.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, ''))));

  if (isTimeOnly) {
    const totalSeconds = Math.round(serial * 86400);
    const hh = Math.floor(totalSeconds / 3600) % 24;
    const mm = Math.floor((totalSeconds % 3600) / 60);
    const ss = totalSeconds % 60;
    return ss > 0 ? `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}` : `${pad2(hh)}:${pad2(mm)}`;
  }

  let wholeDays = Math.floor(serial);
  let fracDay = serial - wholeDays;
  if (fracDay < 0) {
    wholeDays -= 1;
    fracDay += 1;
  }

  const baseMs = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  // Excel's 1900 leap-year bug treats serial 60 as 1900-02-29; serials < 60 are off by 1 day from 1899-12-30
  const adjustedDays = !date1904 && wholeDays > 0 && wholeDays < 60 ? wholeDays + 1 : wholeDays;
  const totalSeconds = Math.round(fracDay * 86400);
  const carryDays = totalSeconds >= 86400 ? 1 : 0;
  const secsInDay = totalSeconds % 86400;
  const dt = new Date(baseMs + (adjustedDays + carryDays) * 86400000);
  const datePart = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  if (secsInDay === 0) return datePart;
  const hh = Math.floor(secsInDay / 3600);
  const mm = Math.floor((secsInDay % 3600) / 60);
  const ss = secsInDay % 60;
  return ss > 0
    ? `${datePart} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`
    : `${datePart} ${pad2(hh)}:${pad2(mm)}`;
}

function parseCellCoord(ref: string): { rowIdx: number; colIdx: number } | null {
  const m = ref.match(/^\$?([A-Za-z]{1,4})\$?(\d+)$/);
  if (!m) return null;
  const colIdx = lettersToColIndex(m[1]) - 1;
  const rowIdx = Number(m[2]) - 1;
  if (colIdx < 0 || rowIdx < 0) return null;
  return { rowIdx, colIdx };
}

function normalizeZipPath(path: string): string {
  const raw = path.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = raw.split('/');
  const resolved: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || p === '.') continue;
    if (p === '..') resolved.pop();
    else resolved.push(p);
  }
  return resolved.join('/');
}

async function inflateDeflateRaw(payload: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Your browser does not support built-in XLSX decompression. Please save as .csv or update your browser.');
  }
  // Copy slice into a standard ArrayBuffer for strict BlobPart typing
  const copy = new Uint8Array(payload.byteLength);
  copy.set(payload);
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([copy.buffer]).stream().pipeThrough(ds);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function unzipXlsxEntries(buffer: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  if (len < 22) {
    throw new Error('Invalid Excel (.xlsx) file: file is too small or corrupted.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const maxCommentLen = 65535;
  const minOffset = Math.max(0, len - 22 - maxCommentLen);
  let eocdOffset = -1;
  for (let i = len - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid Excel (.xlsx) file: ZIP directory not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + 4 > len) {
    throw new Error('Invalid Excel (.xlsx) file: corrupted central directory offset.');
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const rawEntries: Array<{
    name: string;
    method: number;
    compSize: number;
    localOffset: number;
  }> = [];

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > len || view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
    const name = normalizeZipPath(decoder.decode(nameBytes));
    rawEntries.push({ name, method, compSize, localOffset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  const entryMap = new Map<string, Uint8Array>();
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!entry.name || entry.name.endsWith('/')) continue;
    // Only inflate XML/rels files needed for workbook fidelity (keeps huge media-heavy files fast)
    const lowerName = entry.name.toLowerCase();
    if (!lowerName.endsWith('.xml') && !lowerName.endsWith('.rels')) continue;
    if (entry.localOffset + 30 > len) continue;
    if (view.getUint32(entry.localOffset, true) !== 0x04034b50) continue;

    const lNameLen = view.getUint16(entry.localOffset + 26, true);
    const lExtraLen = view.getUint16(entry.localOffset + 28, true);
    const dataStart = entry.localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > len) continue;
    const payload = bytes.subarray(dataStart, dataEnd);

    let unpacked: Uint8Array;
    if (entry.method === 0) {
      unpacked = payload.slice();
    } else if (entry.method === 8) {
      unpacked = await inflateDeflateRaw(payload);
    } else {
      continue;
    }
    entryMap.set(entry.name, unpacked);
    entryMap.set(lowerName, unpacked);
  }

  return entryMap;
}

function getZipEntry(entries: Map<string, Uint8Array>, path: string): Uint8Array | undefined {
  const norm = normalizeZipPath(path);
  return entries.get(norm) || entries.get(norm.toLowerCase());
}

async function parseXlsxFileLossless(
  file: File,
  onProgress?: (label: string) => void,
): Promise<ParsedWorkbookData> {
  onProgress?.('Reading Excel archive...');
  const buffer = await file.arrayBuffer();
  const entries = await unzipXlsxEntries(buffer);

  const wbBytes = getZipEntry(entries, 'xl/workbook.xml');
  if (!wbBytes) {
    throw new Error('Could not find xl/workbook.xml inside this Excel file.');
  }
  const wbDoc = parseXmlBytes(wbBytes);
  const wbPropsEl = getFirstXmlChildByLocalName(wbDoc.documentElement, 'workbookPr');
  const date1904 =
    wbPropsEl?.getAttribute('date1904') === '1' ||
    wbPropsEl?.getAttribute('date1904') === 'true';

  // Parse workbook relationships (rId -> target path)
  const relsBytes = getZipEntry(entries, 'xl/_rels/workbook.xml.rels');
  const relMap = new Map<string, string>();
  if (relsBytes) {
    const relsDoc = parseXmlBytes(relsBytes);
    const relNodes = getXmlChildrenByLocalName(relsDoc.documentElement, 'Relationship');
    for (let i = 0; i < relNodes.length; i++) {
      const id = relNodes[i].getAttribute('Id') || '';
      const target = relNodes[i].getAttribute('Target') || '';
      if (id && target) {
        const cleanTarget = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
        relMap.set(id, normalizeZipPath(cleanTarget));
      }
    }
  }

  // Parse sharedStrings.xml with exact whitespace & Amharic/Unicode preservation
  onProgress?.('Reading shared text & Unicode...');
  const sharedStrings: string[] = [];
  const ssBytes = getZipEntry(entries, 'xl/sharedStrings.xml');
  if (ssBytes) {
    const ssDoc = parseXmlBytes(ssBytes);
    const siNodes = getXmlChildrenByLocalName(ssDoc.documentElement, 'si');
    for (let i = 0; i < siNodes.length; i++) {
      sharedStrings.push(extractXmlPreservedText(siNodes[i]));
      if (i > 0 && i % 4000 === 0) {
        await yieldToMainThread();
      }
    }
  }

  // Parse styles.xml to detect date-formatted cell style indexes accurately
  const customNumFmts = new Map<number, string>();
  const cellXfDateInfo: Array<{ isDate: boolean; numFmtId: number; fmtCode?: string }> = [];
  const stylesBytes = getZipEntry(entries, 'xl/styles.xml');
  if (stylesBytes) {
    const stDoc = parseXmlBytes(stylesBytes);
    const numFmtsEl = getFirstXmlChildByLocalName(stDoc.documentElement, 'numFmts');
    if (numFmtsEl) {
      const fmts = getXmlChildrenByLocalName(numFmtsEl, 'numFmt');
      for (let i = 0; i < fmts.length; i++) {
        const id = Number(fmts[i].getAttribute('numFmtId'));
        const code = fmts[i].getAttribute('formatCode') || '';
        if (Number.isFinite(id)) customNumFmts.set(id, code);
      }
    }
    const cellXfsEl = getFirstXmlChildByLocalName(stDoc.documentElement, 'cellXfs');
    if (cellXfsEl) {
      const xfs = getXmlChildrenByLocalName(cellXfsEl, 'xf');
      for (let i = 0; i < xfs.length; i++) {
        const numFmtId = Number(xfs[i].getAttribute('numFmtId') || '0');
        const fmtCode = customNumFmts.get(numFmtId);
        cellXfDateInfo.push({
          isDate: isExcelDateNumFmt(numFmtId, fmtCode),
          numFmtId,
          fmtCode,
        });
      }
    }
  }

  // Locate sheets in exact workbook order
  const sheetsContainer = getFirstXmlChildByLocalName(wbDoc.documentElement, 'sheets');
  const sheetEls = sheetsContainer ? getXmlChildrenByLocalName(sheetsContainer, 'sheet') : [];
  const sheets: ParsedSheetData[] = [];

  for (let sIdx = 0; sIdx < sheetEls.length; sIdx++) {
    const sEl = sheetEls[sIdx];
    const sheetName = sEl.getAttribute('name') || `Sheet${sIdx + 1}`;
    const rId =
      sEl.getAttribute('r:id') ||
      sEl.getAttributeNS(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        'id',
      ) ||
      '';
    const sheetPath = relMap.get(rId) || `xl/worksheets/sheet${sIdx + 1}.xml`;
    const sheetBytes = getZipEntry(entries, sheetPath);
    if (!sheetBytes) continue;

    onProgress?.(`Parsing "${sheetName}"...`);
    const sheetDoc = parseXmlBytes(sheetBytes);
    const dimEl = getFirstXmlChildByLocalName(sheetDoc.documentElement, 'dimension');
    const dimRef = dimEl?.getAttribute('ref') || '';
    let maxRowIdx = -1;
    let maxColIdx = -1;
    if (dimRef.includes(':')) {
      const endPart = dimRef.split(':')[1];
      const endCoord = parseCellCoord(endPart);
      if (endCoord) {
        maxRowIdx = Math.max(maxRowIdx, endCoord.rowIdx);
        maxColIdx = Math.max(maxColIdx, endCoord.colIdx);
      }
    } else if (dimRef) {
      const singleCoord = parseCellCoord(dimRef);
      if (singleCoord) {
        maxRowIdx = Math.max(maxRowIdx, singleCoord.rowIdx);
        maxColIdx = Math.max(maxColIdx, singleCoord.colIdx);
      }
    }

    const sheetDataEl = getFirstXmlChildByLocalName(sheetDoc.documentElement, 'sheetData');
    const rowEls = sheetDataEl ? getXmlChildrenByLocalName(sheetDataEl, 'row') : [];
    const rowMap = new Map<number, string[]>();
    const sharedFormulas = new Map<string, { formula: string; rowIdx: number; colIdx: number }>();
    let formulaCount = 0;
    let lastRowCursor = -1;

    for (let r = 0; r < rowEls.length; r++) {
      const rowEl = rowEls[r];
      const rAttr = rowEl.getAttribute('r');
      const rowIdx = rAttr ? Number(rAttr) - 1 : lastRowCursor + 1;
      if (rowIdx < 0) continue;
      lastRowCursor = rowIdx;
      if (rowIdx > maxRowIdx) maxRowIdx = rowIdx;

      const cellEls = getXmlChildrenByLocalName(rowEl, 'c');
      const rowArr: string[] = [];
      let lastColCursor = -1;

      for (let c = 0; c < cellEls.length; c++) {
        const cEl = cellEls[c];
        const cRef = cEl.getAttribute('r');
        const coord = cRef ? parseCellCoord(cRef) : null;
        const colIdx = coord ? coord.colIdx : lastColCursor + 1;
        if (colIdx < 0) continue;
        lastColCursor = colIdx;
        if (colIdx > maxColIdx) maxColIdx = colIdx;

        const fEl = getFirstXmlChildByLocalName(cEl, 'f');
        const vEl = getFirstXmlChildByLocalName(cEl, 'v');
        const isEl = getFirstXmlChildByLocalName(cEl, 'is');
        const cellType = cEl.getAttribute('t') || '';
        const styleIdxRaw = cEl.getAttribute('s');
        const styleInfo = styleIdxRaw !== null ? cellXfDateInfo[Number(styleIdxRaw)] : undefined;

        let cellValue = '';
        if (fEl) {
          const fText = fEl.textContent ?? '';
          const fType = fEl.getAttribute('t') || '';
          const si = fEl.getAttribute('si');
          if (fText) {
            const cleanF = fText.startsWith('=') ? fText.slice(1) : fText;
            if (fType === 'shared' && si !== null) {
              sharedFormulas.set(si, { formula: `=${cleanF}`, rowIdx, colIdx });
            }
            cellValue = `=${cleanF}`;
            formulaCount++;
          } else if (fType === 'shared' && si !== null) {
            const master = sharedFormulas.get(si);
            if (master) {
              cellValue = shiftFormulaReferences(
                master.formula,
                rowIdx - master.rowIdx,
                colIdx - master.colIdx,
              );
              formulaCount++;
            } else if (vEl && vEl.textContent !== null) {
              cellValue = vEl.textContent;
            }
          } else if (vEl && vEl.textContent !== null) {
            cellValue = vEl.textContent;
          }
        } else if (cellType === 's') {
          const ssIdx = Number(vEl?.textContent ?? '');
          cellValue = Number.isFinite(ssIdx) && ssIdx >= 0 && ssIdx < sharedStrings.length
            ? sharedStrings[ssIdx]
            : '';
        } else if (cellType === 'inlineStr') {
          cellValue = isEl ? extractXmlPreservedText(isEl) : '';
        } else if (cellType === 'str' || cellType === 'e') {
          cellValue = vEl?.textContent ?? '';
        } else if (cellType === 'b') {
          const rawBool = (vEl?.textContent ?? '').trim();
          cellValue = rawBool === '1' || rawBool.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
        } else if (vEl && vEl.textContent !== null) {
          const rawV = vEl.textContent;
          if (styleInfo && styleInfo.isDate && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawV.trim())) {
            cellValue = formatExcelSerialDate(
              Number(rawV),
              date1904,
              styleInfo.fmtCode,
              styleInfo.numFmtId,
            );
          } else {
            // Preserve raw string representation from Excel without mutating formatting or precision
            cellValue = rawV;
          }
        }

        if (rowArr.length <= colIdx) {
          for (let pad = rowArr.length; pad < colIdx; pad++) rowArr.push('');
        }
        rowArr[colIdx] = cellValue;
      }

      rowMap.set(rowIdx, rowArr);
      if (r > 0 && r % 800 === 0) {
        onProgress?.(`Parsing "${sheetName}" (${r.toLocaleString()} rows)...`);
        await yieldToMainThread();
      }
    }

    const colCount = Math.max(0, maxColIdx + 1);
    const rowCount = Math.max(0, maxRowIdx + 1);
    const grid: string[][] = new Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
      const existing = rowMap.get(r);
      if (existing) {
        if (existing.length < colCount) {
          const padded = existing.slice();
          while (padded.length < colCount) padded.push('');
          grid[r] = padded;
        } else {
          grid[r] = existing;
        }
      } else {
        grid[r] = new Array<string>(colCount).fill('');
      }
      if (r > 0 && r % 1500 === 0) {
        await yieldToMainThread();
      }
    }

    sheets.push({ name: sheetName, grid, colCount, rowCount, formulaCount });
  }

  if (sheets.length === 0) {
    throw new Error('No readable worksheets were found inside this Excel file.');
  }

  return { fileName: file.name, fileType: 'xlsx', sheets };
}

function detectCsvDelimiter(sampleText: string): string {
  const candidates = [',', '\t', ';'];
  const counts = [0, 0, 0];
  let inQuotes = false;
  let lines = 0;
  for (let i = 0; i < sampleText.length && lines < 10; i++) {
    const ch = sampleText[i];
    if (ch === '"') {
      if (inQuotes && sampleText[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === '\n') lines++;
      else {
        const idx = candidates.indexOf(ch);
        if (idx >= 0) counts[idx]++;
      }
    }
  }
  let bestIdx = 0;
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] > counts[bestIdx]) bestIdx = i;
  }
  return candidates[bestIdx];
}

async function parseDelimitedFileLossless(
  file: File,
  forceTab: boolean,
  onProgress?: (label: string) => void,
): Promise<ParsedWorkbookData> {
  onProgress?.('Reading file text...');
  const buf = await file.arrayBuffer();
  let text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(buf));
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip UTF-8 BOM without touching spaces

  const delimiter = forceTab ? '\t' : detectCsvDelimiter(text.slice(0, 16384));
  const rawRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let maxCols = 0;
  let formulaCount = 0;
  const textLen = text.length;

  for (let i = 0; i < textLen; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field === '') {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === delimiter) {
      if (field.trim().startsWith('=')) formulaCount++;
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (field.trim().startsWith('=')) formulaCount++;
      row.push(field);
      field = '';
      if (row.length > maxCols) maxCols = row.length;
      rawRows.push(row);
      row = [];
      if (rawRows.length % 1500 === 0) {
        onProgress?.(`Parsing rows (${rawRows.length.toLocaleString()})...`);
        await yieldToMainThread();
      }
    } else {
      field += ch;
    }
  }

  // Push trailing row if file doesn't end with a newline
  if (field !== '' || row.length > 0) {
    if (field.trim().startsWith('=')) formulaCount++;
    row.push(field);
    if (row.length > maxCols) maxCols = row.length;
    rawRows.push(row);
  }

  // Pad every row to exact maxCols so no empty trailing column is dropped
  for (let r = 0; r < rawRows.length; r++) {
    while (rawRows[r].length < maxCols) rawRows[r].push('');
  }

  const sheetName = file.name.replace(/\.[^.]+$/, '') || 'Imported';
  return {
    fileName: file.name,
    fileType: forceTab ? 'tsv' : 'csv',
    sheets: [
      {
        name: sheetName,
        grid: rawRows,
        colCount: maxCols,
        rowCount: rawRows.length,
        formulaCount,
      },
    ],
  };
}

async function parseWithGlobalXlsxIfAvailable(
  file: File,
  onProgress?: (label: string) => void,
): Promise<ParsedWorkbookData> {
  const xlsx = (window as unknown as { XLSX?: GlobalXlsxLib }).XLSX;
  if (!xlsx || !xlsx.utils) {
    throw new Error(
      'Legacy .xls/.ods files require Excel (.xlsx) or CSV format in this view. Please re-save the file as .xlsx or .csv and try again.',
    );
  }
  onProgress?.('Reading workbook...');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const wb = xlsx.read(bytes, {
    type: 'array',
    raw: true,
    cellFormula: true,
    cellDates: false,
    cellText: true,
  });
  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);
  const sheets: ParsedSheetData[] = [];

  for (let si = 0; si < wb.SheetNames.length; si++) {
    const name = wb.SheetNames[si];
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const ref = typeof ws['!ref'] === 'string' ? ws['!ref'] : 'A1';
    const range = xlsx.utils.decode_range(ref);
    const colCount = Math.max(0, range.e.c + 1);
    const rowCount = Math.max(0, range.e.r + 1);
    const grid: string[][] = new Array(rowCount);
    let formulaCount = 0;

    for (let r = 0; r < rowCount; r++) {
      const rowArr = new Array<string>(colCount);
      for (let c = 0; c < colCount; c++) {
        const addr = xlsx.utils.encode_cell({ r, c });
        const cellObj = ws[addr] as GlobalXlsxSheetCell | undefined;
        if (!cellObj) {
          rowArr[c] = '';
          continue;
        }
        if (typeof cellObj.f === 'string' && cellObj.f.length > 0) {
          rowArr[c] = cellObj.f.startsWith('=') ? cellObj.f : `=${cellObj.f}`;
          formulaCount++;
        } else if (cellObj.t === 's' || cellObj.t === 'str' || cellObj.t === 'e') {
          rowArr[c] = cellObj.v !== undefined && cellObj.v !== null ? String(cellObj.v) : '';
        } else if (cellObj.t === 'b') {
          rowArr[c] = cellObj.v ? 'TRUE' : 'FALSE';
        } else if (cellObj.t === 'n' && typeof cellObj.v === 'number') {
          if (typeof cellObj.z === 'string' && isExcelDateNumFmt(-1, cellObj.z)) {
            rowArr[c] = formatExcelSerialDate(cellObj.v, date1904, cellObj.z);
          } else {
            rowArr[c] = typeof cellObj.w === 'string' ? cellObj.w : String(cellObj.v);
          }
        } else if (typeof cellObj.w === 'string') {
          rowArr[c] = cellObj.w;
        } else if (cellObj.v !== undefined && cellObj.v !== null) {
          rowArr[c] = String(cellObj.v);
        } else {
          rowArr[c] = '';
        }
      }
      grid[r] = rowArr;
      if (r > 0 && r % 800 === 0) {
        onProgress?.(`Parsing "${name}" (${r.toLocaleString()} rows)...`);
        await yieldToMainThread();
      }
    }
    sheets.push({ name, grid, colCount, rowCount, formulaCount });
  }

  if (sheets.length === 0) {
    throw new Error('No worksheets found in this workbook.');
  }
  return { fileName: file.name, fileType: 'xls', sheets };
}

function shiftExcelFormulaForHeaderOffset(formula: string): string {
  // Shift Excel row references > 1 down by 1 when row 1 is used as table headers, preserving $ locks & string/brace literals
  const segments = formula.match(/"(?:[^"]|"")*"|\{[^}]+\}|[^"{]+/g) || [formula];
  return segments
    .map((seg) => {
      if (seg.startsWith('"') || seg.startsWith('{')) return seg;
      return seg.replace(
        /(^|[^A-Za-z0-9_$])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/gi,
        (_m, prefix: string, colLock: string, letters: string, rowLock: string, rowStr: string) => {
          const rowNum = Number(rowStr);
          const nextRow = rowNum > 1 ? rowNum - 1 : 1;
          return `${prefix}${colLock}${letters}${rowLock}${nextRow}`;
        },
      );
    })
    .join('');
}

function makeImportedColumnDef(id: string, exactName: string): ColumnDef {
  return {
    id,
    name: exactName,
    type: 'text',
    widthMultiplier: 1.0,
    currency: 'None',
    thousandSeparator: false,
    decimals: 2,
    style: {
      bold: false,
      italic: false,
      align: 'left',
      color: '#1E293B',
      bgColor: '#FFFFFF',
    },
    includeInGraph: false,
  };
}

interface ExcelImportModalProps {
  workbook: ParsedWorkbookData;
  existingColCount: number;
  existingRowCount: number;
  isImporting: boolean;
  progress: { done: number; total: number; label: string } | null;
  errorMsg: string | null;
  onConfirm: (opts: {
    sheetIndex: number;
    mode: 'replace' | 'append';
    firstRowIsHeader: boolean;
  }) => void;
  onClose: () => void;
}

const ExcelImportModal: React.FC<ExcelImportModalProps> = React.memo(
  ({
    workbook,
    existingColCount,
    existingRowCount,
    isImporting,
    progress,
    errorMsg,
    onConfirm,
    onClose,
  }) => {
    const [sheetIndex, setSheetIndex] = useState(0);
    const [mode, setMode] = useState<'replace' | 'append'>('replace');
    const [firstRowIsHeader, setFirstRowIsHeader] = useState(true);

    const activeSheet = workbook.sheets[sheetIndex] || workbook.sheets[0];
    const dataRowCount = activeSheet
      ? Math.max(0, firstRowIsHeader ? activeSheet.rowCount - 1 : activeSheet.rowCount)
      : 0;
    const headerRow =
      activeSheet && firstRowIsHeader && activeSheet.grid.length > 0
        ? activeSheet.grid[0]
        : null;
    const previewRows = activeSheet
      ? activeSheet.grid.slice(firstRowIsHeader ? 1 : 0, firstRowIsHeader ? 6 : 5)
      : [];
    const previewColLimit = Math.min(activeSheet?.colCount || 0, 8);

    const estimatedBytes = useMemo(() => {
      if (!activeSheet) return 0;
      let total = 0;
      const maxSample = Math.min(activeSheet.rowCount, 400);
      for (let r = 0; r < maxSample; r++) {
        const row = activeSheet.grid[r];
        if (!row) continue;
        for (let c = 0; c < row.length; c++) {
          total += (row[c]?.length || 0) + 18;
        }
        total += 40;
      }
      if (maxSample === 0) return 0;
      return Math.round((total / maxSample) * activeSheet.rowCount);
    }, [activeSheet]);

    const isLargePayload = estimatedBytes > 4 * 1024 * 1024;
    const progressPct =
      progress && progress.total > 0
        ? Math.min(100, Math.round((progress.done / progress.total) * 100))
        : 0;

    return (
      <div
        className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        onClick={() => {
          if (!isImporting) onClose();
        }}
      >
        <div
          className="w-full max-w-2xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="bg-[#0D47A1] text-white px-4 py-3 flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <FileSpreadsheet size={19} className="text-emerald-300 shrink-0" />
              <div className="min-w-0">
                <div className="text-sm font-bold truncate">Import Excel / File</div>
                <div className="text-[11px] text-blue-100 truncate">{workbook.fileName}</div>
              </div>
            </div>
            <button
              type="button"
              disabled={isImporting}
              onClick={onClose}
              className="p-1.5 rounded-full hover:bg-white/15 disabled:opacity-40 transition"
              aria-label="Close import modal"
            >
              <X size={18} />
            </button>
          </div>

          <div className="p-4 space-y-3.5 max-h-[82vh] overflow-y-auto text-xs text-slate-800">
            {/* Sheet Selector & Summary */}
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl p-3">
              <div className="space-y-0.5">
                <div className="font-bold text-slate-900">
                  {activeSheet?.colCount.toLocaleString() || 0} columns ×{' '}
                  {dataRowCount.toLocaleString()} data rows
                </div>
                <div className="text-[11px] text-slate-500">
                  Exact order &amp; text preserved
                  {activeSheet && activeSheet.formulaCount > 0
                    ? ` • ${activeSheet.formulaCount.toLocaleString()} live formulas (=)`
                    : ''}
                  {estimatedBytes > 0
                    ? ` • ~${(estimatedBytes / (1024 * 1024)).toFixed(2)} MB`
                    : ''}
                </div>
              </div>
              {workbook.sheets.length > 1 && (
                <label className="flex items-center gap-1.5 font-semibold text-slate-700">
                  <span>Sheet:</span>
                  <select
                    disabled={isImporting}
                    value={sheetIndex}
                    onChange={(e) => setSheetIndex(Number(e.target.value))}
                    className="px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs font-semibold outline-none focus:border-[#1976D2]"
                  >
                    {workbook.sheets.map((s, idx) => (
                      <option key={`${s.name}_${idx}`} value={idx}>
                        {s.name} ({s.rowCount}r × {s.colCount}c)
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {/* Import Mode & Header Row */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label
                className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                  mode === 'replace'
                    ? 'border-[#1976D2] bg-blue-50/70'
                    : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <input
                  type="radio"
                  name="excel-import-mode"
                  checked={mode === 'replace'}
                  disabled={isImporting}
                  onChange={() => setMode('replace')}
                  className="mt-0.5 accent-[#1976D2]"
                />
                <div>
                  <div className="font-bold text-slate-900">Replace Table (Exact 1:1)</div>
                  <div className="text-[11px] text-slate-500">
                    Keep every column &amp; row exactly as in file (replaces {existingRowCount}{' '}
                    rows, {existingColCount} cols).
                  </div>
                </div>
              </label>

              <label
                className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                  mode === 'append'
                    ? 'border-[#1976D2] bg-blue-50/70'
                    : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <input
                  type="radio"
                  name="excel-import-mode"
                  checked={mode === 'append'}
                  disabled={isImporting}
                  onChange={() => setMode('append')}
                  className="mt-0.5 accent-[#1976D2]"
                />
                <div>
                  <div className="font-bold text-slate-900">Append Rows</div>
                  <div className="text-[11px] text-slate-500">
                    Keep existing table rows and append all {dataRowCount.toLocaleString()} new
                    rows in order.
                  </div>
                </div>
              </label>
            </div>

            <label className="flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={firstRowIsHeader}
                disabled={isImporting}
                onChange={(e) => setFirstRowIsHeader(e.target.checked)}
                className="rounded accent-[#1976D2]"
              />
              <span>Row 1 contains column headers (uncheck to import Row 1 as data)</span>
            </label>

            {isLargePayload && (
              <div className="flex items-start gap-2 p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900">
                <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                <div className="text-[11px] leading-snug">
                  Large file (~{(estimatedBytes / (1024 * 1024)).toFixed(1)} MB). All{' '}
                  {dataRowCount.toLocaleString()} rows will be imported without truncation and
                  sent to the table state/sync. Browser localStorage typically caps around 5 MB,
                  so consider syncing with Supabase if you reload later.
                </div>
              </div>
            )}

            {errorMsg && (
              <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 font-medium text-[11px]">
                {errorMsg}
              </div>
            )}

            {/* Preview Table */}
            {activeSheet && previewColLimit > 0 && (
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="bg-slate-100 px-3 py-1.5 text-[11px] font-bold text-slate-600 flex items-center justify-between">
                  <span>Preview (first {previewRows.length} rows)</span>
                  {activeSheet.colCount > previewColLimit && (
                    <span className="font-normal text-slate-500">
                      Showing {previewColLimit} of {activeSheet.colCount} columns (all will import)
                    </span>
                  )}
                </div>
                <div className="overflow-x-auto max-h-44">
                  <table className="w-full border-collapse text-[11px]">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200">
                        <th className="px-2 py-1 text-left font-mono text-slate-400 border-r border-slate-200 w-8">
                          #
                        </th>
                        {Array.from({ length: previewColLimit }).map((_, ci) => (
                          <th
                            key={ci}
                            className="px-2 py-1 text-left font-bold text-slate-700 border-r border-slate-200 whitespace-pre max-w-[160px] truncate"
                          >
                            <span className="font-mono text-[10px] text-slate-400 mr-1">
                              {colIndexToLetters(ci + 1)}
                            </span>
                            {headerRow ? headerRow[ci] ?? '' : ''}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewRows.map((pRow, ri) => (
                        <tr key={ri} className="border-b border-slate-100 last:border-b-0">
                          <td className="px-2 py-1 font-mono text-slate-400 border-r border-slate-100">
                            {ri + 1}
                          </td>
                          {Array.from({ length: previewColLimit }).map((_, ci) => (
                            <td
                              key={ci}
                              className="px-2 py-1 text-slate-800 border-r border-slate-100 whitespace-pre max-w-[160px] truncate"
                            >
                              {pRow[ci] ?? ''}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Chunked Import Progress */}
            {isImporting && progress && (
              <div className="space-y-1.5 bg-blue-50 border border-blue-200 rounded-xl p-3">
                <div className="flex items-center justify-between text-[11px] font-bold text-[#0D47A1]">
                  <span className="flex items-center gap-1.5">
                    <Loader2 size={13} className="animate-spin" />
                    <span>{progress.label}</span>
                  </span>
                  <span className="font-mono">{progressPct}%</span>
                </div>
                <div className="h-2 bg-blue-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#1976D2] transition-all duration-150"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isImporting}
                onClick={onClose}
                className="px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold disabled:opacity-40 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isImporting || !activeSheet || activeSheet.colCount === 0}
                onClick={() => onConfirm({ sheetIndex, mode, firstRowIsHeader })}
                className="px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#0D47A1] text-white font-bold flex items-center gap-1.5 disabled:opacity-40 transition shadow-xs"
              >
                {isImporting ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Check size={14} />
                )}
                <span>
                  Import All {dataRowCount.toLocaleString()} Rows
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  },
);

interface InlineCellInputProps {
  initialValue: string;
  onCommit: (val: string) => void;
  onCancel: () => void;
  onOpenWritePad: (currentDraft: string) => void;
}

const InlineCellInput: React.FC<InlineCellInputProps> = React.memo(
  ({ initialValue, onCommit, onCancel, onOpenWritePad }) => {
    const [draft, setDraft] = useState(initialValue);
    const committedRef = useRef(false);

    useEffect(() => {
      setDraft(initialValue);
      committedRef.current = false;
    }, [initialValue]);

    const handleCommit = () => {
      if (committedRef.current) return;
      committedRef.current = true;
      onCommit(draft);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleCommit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        committedRef.current = true;
        onCancel();
      }
    };

    return (
      <div className="flex items-center w-full h-full bg-white border-2 border-[#1976D2] shadow-xs">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={handleCommit}
          onKeyDown={handleKeyDown}
          autoFocus
          className="w-full h-full px-2.5 py-2 bg-transparent outline-none text-xs sm:text-sm font-medium min-w-0"
        />
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            committedRef.current = true;
            onOpenWritePad(draft);
          }}
          className="px-1.5 py-1.5 text-slate-400 hover:text-[#0D47A1] shrink-0"
          title="Open Write Pad / fx Formula Picker"
          aria-label="Open Write Pad"
        >
          <FileEdit size={14} />
        </button>
      </div>
    );
  },
);

interface TableRowProps {
  row: BotRow;
  rowIndex: number;
  allRows: BotRow[];
  columns: ColumnDef[];
  columnMetas: PreparedColumnMeta[];
  isSelected: boolean;
  editingColId: string | null;
  activeColId: string | null;
  fillColRange: string | null;
  isFormulaPicking: boolean;
  onToggleRowSelect: (rowId: string, checked: boolean) => void;
  onActivateCell: (rowId: string, colId: string, rowIndex: number, colIndex: number) => void;
  onOpenWritePadCell: (rowId: string, colId: string, draftOverride?: string) => void;
  onCommitInlineCell: (rowId: string, colId: string, rawVal: string) => void;
  onCancelInlineEdit: () => void;
  onToggleCheckboxCell: (rowId: string, colId: string) => void;
  onFillFormula: (
    sourceRowId: string,
    sourceColId: string,
    targetRowId: string,
    targetColId: string,
  ) => void;
  onOpenRowContextMenu: (
    rowId: string,
    colId: string | null,
    rowIndex: number,
    clientX: number,
    clientY: number,
  ) => void;
  onStartFillDrag: (
    sourceRowId: string,
    sourceColId: string,
    sourceRowIdx: number,
    sourceColIdx: number,
  ) => void;
}

const MemoTableRow: React.FC<TableRowProps> = React.memo(
  ({
    row,
    rowIndex,
    allRows,
    columns,
    columnMetas,
    isSelected,
    editingColId,
    activeColId,
    fillColRange,
    isFormulaPicking,
    onToggleRowSelect,
    onActivateCell,
    onOpenWritePadCell,
    onCommitInlineCell,
    onCancelInlineEdit,
    onToggleCheckboxCell,
    onFillFormula,
    onOpenRowContextMenu,
    onStartFillDrag,
  }) => {
    const longPressTimerRef = useRef<number | null>(null);
    const longPressTriggeredRef = useRef(false);
    const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

    const clearLongPress = useCallback(() => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      touchOriginRef.current = null;
    }, []);

    useEffect(() => clearLongPress, [clearLongPress]);

    const startLongPress = (
      colId: string | null,
      clientX: number,
      clientY: number,
    ) => {
      clearLongPress();
      longPressTriggeredRef.current = false;
      touchOriginRef.current = { x: clientX, y: clientY };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        longPressTriggeredRef.current = true;
        onOpenRowContextMenu(row.id, colId, rowIndex, clientX, clientY);
      }, 480);
    };

    const fillBg = row._fillColor ? String(row._fillColor) : undefined;
    const rowBaseOpaqueBg = fillBg
      ? fillBg
      : isSelected
      ? '#EFF6FF'
      : rowIndex % 2 === 1
      ? '#F9FAFB'
      : '#FFFFFF';

    return (
      <tr
        onContextMenu={(e) => {
          e.preventDefault();
          clearLongPress();
          onOpenRowContextMenu(row.id, null, rowIndex, e.clientX, e.clientY);
        }}
        onTouchMove={(e) => {
          const origin = touchOriginRef.current;
          const touch = e.touches[0];
          if (origin && touch) {
            if (
              Math.abs(touch.clientX - origin.x) > 10 ||
              Math.abs(touch.clientY - origin.y) > 10
            ) {
              clearLongPress();
            }
          }
        }}
        onTouchEnd={clearLongPress}
        onTouchCancel={clearLongPress}
        style={{
          backgroundColor: rowBaseOpaqueBg,
          ...(isSelected ? { boxShadow: 'inset 3px 0 0 #1976D2' } : undefined),
        }}
        className="hover:bg-[#F8FAFC]"
      >
        {/* Frozen Row Number Column (1, 2, 3...) */}
        <td
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            clearLongPress();
            onOpenRowContextMenu(row.id, null, rowIndex, e.clientX, e.clientY);
          }}
          onTouchStart={(e) => {
            const touch = e.touches[0];
            if (touch) startLongPress(null, touch.clientX, touch.clientY);
          }}
          style={{
            backgroundColor: fillBg ? fillBg : isSelected ? '#DBEAFE' : '#F8FAFC',
          }}
          className="sticky left-0 z-[25] w-12 min-w-[48px] max-w-[48px] border-r border-b border-gray-300 text-center font-bold text-gray-500 py-2.5 px-1 whitespace-nowrap"
        >
          <div className="flex items-center justify-center gap-1">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={(e) => onToggleRowSelect(row.id, e.target.checked)}
              className="rounded text-[#1976D2] focus:ring-0 cursor-pointer shrink-0"
            />
            <span className="text-[11px] text-gray-600 font-mono tabular-nums min-w-[18px]">
              {rowIndex + 1}
            </span>
          </div>
        </td>

        {/* Cell Values */}
        {columnMetas.map((meta, colIdx) => {
          const col = meta.col;
          const cellValue = row[col.id];
          const isEditing = editingColId === col.id;
          const isFormulaCell =
            typeof cellValue === 'string' && cellValue.trim().startsWith('=');
          const isActive = activeColId === col.id;
          let isFillTarget = false;
          if (fillColRange) {
            const [minC, maxC] = fillColRange.split(':').map(Number);
            isFillTarget = colIdx >= minC && colIdx <= maxC;
          }

          const hasOpaqueColBg =
            Boolean(col.style.bgColor) &&
            col.style.bgColor !== '#FFFFFF' &&
            col.style.bgColor !== 'transparent' &&
            !/^rgba\(/i.test(col.style.bgColor);

          const regularCellBg = isEditing
            ? '#EFF6FF'
            : isFillTarget
            ? '#DBEAFE'
            : fillBg
            ? fillBg
            : hasOpaqueColBg
            ? col.style.bgColor
            : undefined;

          if (meta.isCheckbox) {
            return (
              <td
                key={col.id}
                data-cell-row-idx={rowIndex}
                data-cell-col-idx={colIdx}
                onClick={(e) => {
                  if (isFormulaPicking) {
                    e.preventDefault();
                    onActivateCell(row.id, col.id, rowIndex, colIdx);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  clearLongPress();
                  onOpenRowContextMenu(row.id, col.id, rowIndex, e.clientX, e.clientY);
                }}
                onTouchStart={(e) => {
                  const touch = e.touches[0];
                  if (touch) startLongPress(col.id, touch.clientX, touch.clientY);
                }}
                className={`${
                  isFormulaPicking ? 'hover:ring-2 hover:ring-inset hover:ring-amber-400 cursor-crosshair' : ''
                } border-r border-b border-gray-200 px-3 py-2 text-gray-800`}
                style={{
                  ...meta.cellStyle,
                  backgroundColor: regularCellBg,
                }}
              >
                <div className="flex items-center justify-center py-1">
                  <input
                    type="checkbox"
                    checked={Boolean(cellValue)}
                    onChange={() => {
                      if (!isFormulaPicking) onToggleCheckboxCell(row.id, col.id);
                    }}
                    className="w-4 h-4 text-[#1976D2] rounded border-gray-300 focus:ring-0 cursor-pointer"
                  />
                </div>
              </td>
            );
          }

          return (
            <td
              key={col.id}
              data-cell-row-idx={rowIndex}
              data-cell-col-idx={colIdx}
              onClick={() => {
                if (longPressTriggeredRef.current) {
                  longPressTriggeredRef.current = false;
                  return;
                }
                if (!isEditing) onActivateCell(row.id, col.id, rowIndex, colIdx);
              }}
              onDoubleClick={() => {
                if (!isFormulaPicking && !meta.isDate) {
                  onOpenWritePadCell(row.id, col.id);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                clearLongPress();
                onOpenRowContextMenu(row.id, col.id, rowIndex, e.clientX, e.clientY);
              }}
              onTouchStart={(e) => {
                if (isEditing) return;
                const touch = e.touches[0];
                if (touch) startLongPress(col.id, touch.clientX, touch.clientY);
              }}
              draggable={
                !isEditing &&
                cellValue !== undefined &&
                cellValue !== null &&
                String(cellValue).trim() !== ''
              }
              onDragStart={(e) => {
                const canDragFill =
                  !isEditing &&
                  cellValue !== undefined &&
                  cellValue !== null &&
                  String(cellValue).trim() !== '';
                if (!canDragFill) {
                  e.preventDefault();
                  return;
                }
                e.dataTransfer.setData(
                  'application/x-tablebot-formula',
                  JSON.stringify({ rowId: row.id, colId: col.id }),
                );
                e.dataTransfer.effectAllowed = 'copy';
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                try {
                  const source = JSON.parse(
                    e.dataTransfer.getData('application/x-tablebot-formula'),
                  ) as { rowId: string; colId: string };
                  if (source.rowId && source.colId) {
                    onFillFormula(source.rowId, source.colId, row.id, col.id);
                  }
                } catch {
                  /* ignore unrelated drops */
                }
              }}
              className={`relative group ${
                isFillTarget ? 'ring-2 ring-inset ring-[#1976D2]' : ''
              } ${
                isFormulaPicking ? 'hover:ring-2 hover:ring-inset hover:ring-amber-400 cursor-crosshair' : ''
              } border-r border-b border-gray-200 text-gray-800 ${
                isEditing ? 'p-0' : 'px-3 py-2 cursor-text'
              }`}
              style={
                isEditing
                  ? {
                      textAlign: col.style.align || 'left',
                      backgroundColor: '#EFF6FF',
                    }
                  : {
                      ...meta.cellStyle,
                      backgroundColor: regularCellBg,
                    }
              }
            >
              {isEditing ? (
                <InlineCellInput
                  initialValue={
                    cellValue !== undefined && cellValue !== null ? String(cellValue) : ''
                  }
                  onCommit={(val) => onCommitInlineCell(row.id, col.id, val)}
                  onCancel={onCancelInlineEdit}
                  onOpenWritePad={(draft) => onOpenWritePadCell(row.id, col.id, draft)}
                />
              ) : (
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <span
                    className={`flex-1 truncate ${
                      meta.isAmount ? 'cell-amount-highlight text-sm' : ''
                    } ${!meta.isNumeric && !isFormulaCell ? 'whitespace-pre' : ''}`}
                    style={meta.spanStyle}
                  >
                    {formatPreparedCellValue(cellValue, meta, row, columns, allRows, rowIndex)}
                  </span>
                  {meta.isDate && (
                    <Calendar
                      size={13}
                      className="text-blue-400 opacity-65 group-hover:opacity-100 shrink-0"
                    />
                  )}
                  {isFormulaCell && (
                    <span
                      className="text-[9px] font-mono font-bold text-[#0D47A1] bg-blue-50 border border-blue-200 px-1 rounded opacity-75 group-hover:opacity-100 shrink-0"
                      title={String(cellValue)}
                    >
                      fx
                    </span>
                  )}
                </div>
              )}

              {/* Drag Fill Handle for Formulas, Number Series, Date Series, and Copy-Fill */}
              {!isEditing &&
                !isFormulaPicking &&
                cellValue !== undefined &&
                cellValue !== null &&
                String(cellValue).trim() !== '' && (
                  <button
                    type="button"
                    draggable={false}
                    onDragStart={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      onStartFillDrag(row.id, col.id, rowIndex, colIdx);
                    }}
                    onClick={(e) => e.stopPropagation()}
                    className={`touch-none absolute bottom-0 right-0 w-3.5 h-3.5 bg-[#1976D2] border border-white rounded-tl-[3px] cursor-crosshair transition-opacity ${
                      isActive
                        ? 'opacity-100'
                        : isFormulaCell
                        ? 'opacity-45 group-hover:opacity-100'
                        : 'opacity-0 group-hover:opacity-85'
                    }`}
                    title={
                      isFormulaCell
                        ? 'Drag down or right to fill formula (auto-shifts relative refs)'
                        : 'Drag down or right to auto-fill series (numbers, dates, or copy)'
                    }
                    aria-label={isFormulaCell ? 'Drag to fill formula' : 'Drag to auto-fill series'}
                  />
                )}
            </td>
          );
        })}
      </tr>
    );
  },
  (prev, next) => {
    const hasFormula = prev.columns.some((column) => {
      const value = prev.row[column.id];
      return typeof value === 'string' && value.trim().startsWith('=');
    });
    return (
      prev.row === next.row &&
      prev.rowIndex === next.rowIndex &&
      prev.columns === next.columns &&
      prev.columnMetas === next.columnMetas &&
      prev.isSelected === next.isSelected &&
      prev.editingColId === next.editingColId &&
      prev.activeColId === next.activeColId &&
      prev.fillColRange === next.fillColRange &&
      prev.isFormulaPicking === next.isFormulaPicking &&
      prev.onToggleRowSelect === next.onToggleRowSelect &&
      prev.onActivateCell === next.onActivateCell &&
      prev.onOpenWritePadCell === next.onOpenWritePadCell &&
      prev.onCommitInlineCell === next.onCommitInlineCell &&
      prev.onCancelInlineEdit === next.onCancelInlineEdit &&
      prev.onToggleCheckboxCell === next.onToggleCheckboxCell &&
      prev.onFillFormula === next.onFillFormula &&
      prev.onOpenRowContextMenu === next.onOpenRowContextMenu &&
      prev.onStartFillDrag === next.onStartFillDrag &&
      (prev.allRows === next.allRows || !hasFormula)
    );
  },
);

interface WritePadOverlayProps {
  colName: string;
  rowIndex: number;
  colIndex: number;
  initialValue: string;
  isNumeric: boolean;
  columns: ColumnDef[];
  allRows: BotRow[];
  currentRow: BotRow;
  onSave: (value: string) => void;
  onStartPickCell: (currentDraft: string, absLock: boolean) => void;
  onClose: () => void;
}

const WritePadOverlay: React.FC<WritePadOverlayProps> = React.memo(
  ({
    colName,
    rowIndex,
    colIndex,
    initialValue,
    isNumeric,
    columns,
    allRows,
    currentRow,
    onSave,
    onStartPickCell,
    onClose,
  }) => {
    const [draft, setDraft] = useState(initialValue);
    const [absLock, setAbsLock] = useState(false);
    const [customPickCol, setCustomPickCol] = useState(() =>
      colIndexToLetters(Math.max(1, colIndex + 1)),
    );
    const [customPickRow, setCustomPickRow] = useState(() => String(rowIndex + 1));

    const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
    const selRef = useRef<{ start: number; end: number }>({
      start: initialValue.length,
      end: initialValue.length,
    });

    useEffect(() => {
      setDraft(initialValue);
      selRef.current = { start: initialValue.length, end: initialValue.length };
    }, [initialValue]);

    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const syncSelection = () => {
      const el = inputRef.current;
      if (!el) return;
      selRef.current = {
        start: el.selectionStart ?? draft.length,
        end: el.selectionEnd ?? draft.length,
      };
    };

    const insertAtCursor = (snippet: string, ensureFormulaPrefix = true) => {
      setDraft((prev) => {
        const el = inputRef.current;
        const start = el ? el.selectionStart ?? selRef.current.start : selRef.current.start;
        const end = el ? el.selectionEnd ?? selRef.current.end : selRef.current.end;
        const safeStart = Math.max(0, Math.min(start, prev.length));
        const safeEnd = Math.max(safeStart, Math.min(end, prev.length));
        let prefix = prev.slice(0, safeStart);
        const suffix = prev.slice(safeEnd);

        let nextStr: string;
        let nextCaret: number;
        if (ensureFormulaPrefix && !prev.trim().startsWith('=')) {
          nextStr = `=${prefix}${snippet}${suffix}`;
          nextCaret = 1 + prefix.length + snippet.length;
        } else {
          nextStr = `${prefix}${snippet}${suffix}`;
          nextCaret = prefix.length + snippet.length;
        }
        selRef.current = { start: nextCaret, end: nextCaret };
        requestAnimationFrame(() => {
          const inp = inputRef.current;
          if (inp) {
            inp.focus();
            try {
              inp.setSelectionRange(nextCaret, nextCaret);
            } catch {
              /* ignore */
            }
          }
        });
        return nextStr;
      });
    };

    const liveFormulaPreview = useMemo(() => {
      const trimmed = draft.trim();
      if (!trimmed.startsWith('=')) return null;
      return evaluateSimpleFormula(trimmed, currentRow, columns, allRows, rowIndex);
    }, [draft, currentRow, columns, allRows, rowIndex]);

    const currentCellCoord = `${colIndexToLetters(colIndex + 1)}${rowIndex + 1}`;

    return (
      <div
        className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
        onClick={onClose}
      >
        <div
          className="w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="bg-[#0D47A1] text-white px-4 py-3 flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">
                Write Pad / Formula — {colName}
              </div>
              <div className="text-[11px] text-blue-100">
                Cell {currentCellCoord} · Row #{rowIndex + 1}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-full hover:bg-white/15 transition"
              aria-label="Close Write Pad"
            >
              <X size={18} />
            </button>
          </div>

          <div className="p-4 space-y-3 max-h-[82vh] overflow-y-auto">
            {/* Quick fx functions & Lock $ toggle */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold uppercase text-slate-500">
                  fx Functions &amp; Operators
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAbsLock((v) => !v)}
                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold border flex items-center gap-1 transition ${
                      absLock
                        ? 'bg-amber-100 border-amber-400 text-amber-900'
                        : 'bg-slate-100 border-slate-200 text-slate-600 hover:bg-slate-200'
                    }`}
                    title="Toggle $ absolute lock for inserted cell references"
                  >
                    {absLock ? <Lock size={10} /> : <Unlock size={10} />}
                    <span>{absLock ? '$ Locked' : '$ Relative'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onStartPickCell(draft, absLock)}
                    className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-[#1976D2] hover:bg-[#0D47A1] text-white flex items-center gap-1 transition"
                    title="Tap cells directly on the spreadsheet to insert references"
                  >
                    <Crosshair size={11} />
                    <span>Pick Cell on Sheet</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-1">
                {QUICK_FX_FUNCTIONS.map((fx) => (
                  <button
                    key={fx.label}
                    type="button"
                    onClick={() => insertAtCursor(fx.snippet, true)}
                    className="px-2 py-1 rounded-md bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-[10px] font-bold text-indigo-800"
                  >
                    {fx.label}
                  </button>
                ))}
                {['+', '-', '*', '/', '(', ')', ',', ':', '$'].map((sym) => (
                  <button
                    key={sym}
                    type="button"
                    onClick={() => insertAtCursor(sym, true)}
                    className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 border border-slate-200 text-[11px] font-mono font-bold text-slate-700"
                  >
                    {sym}
                  </button>
                ))}
              </div>
            </div>

            {/* Column chips (current-row ref or col-range ref) */}
            <div className="space-y-1">
              <span className="text-[10px] font-bold uppercase text-slate-500 block">
                Click column to insert current-row cell ({rowIndex + 1})
              </span>
              <div className="flex flex-wrap gap-1.5 items-center max-h-24 overflow-y-auto p-1 bg-slate-50 rounded-lg border border-slate-200">
                {columns.map((column, index) => {
                  const letters = colIndexToLetters(index + 1);
                  const refToken = absLock
                    ? `$${letters}$${rowIndex + 1}`
                    : `${letters}${rowIndex + 1}`;
                  return (
                    <button
                      key={column.id}
                      type="button"
                      onClick={() => insertAtCursor(refToken, true)}
                      className="px-2 py-1 rounded-md border border-blue-200 bg-white text-[10px] font-semibold text-blue-800 hover:bg-blue-50 transition"
                      title={`Insert ${refToken} (${column.name})`}
                    >
                      {letters} · {column.name}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Specific Cell Ref Builder (Col + Row # -> Insert Cell / Column Range) */}
            <div className="flex flex-wrap items-center gap-1.5 p-2 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-[10px] font-bold uppercase text-slate-500 mr-1">
                Insert Ref:
              </span>
              <select
                value={customPickCol}
                onChange={(e) => setCustomPickCol(e.target.value)}
                className="px-2 py-1 text-xs font-mono border border-slate-300 rounded-md bg-white outline-none"
                aria-label="Pick column letter"
              >
                {columns.map((c, idx) => {
                  const l = colIndexToLetters(idx + 1);
                  return (
                    <option key={c.id} value={l}>
                      {l} ({c.name})
                    </option>
                  );
                })}
              </select>
              <input
                type="number"
                min={1}
                max={Math.max(1, allRows.length)}
                value={customPickRow}
                onChange={(e) => setCustomPickRow(e.target.value)}
                className="w-16 px-2 py-1 text-xs font-mono border border-slate-300 rounded-md bg-white outline-none"
                placeholder="Row"
                aria-label="Pick row number"
              />
              <button
                type="button"
                onClick={() => {
                  const rNum = Math.max(1, parseInt(customPickRow || '1', 10) || 1);
                  const refStr = absLock
                    ? `$${customPickCol}$${rNum}`
                    : `${customPickCol}${rNum}`;
                  insertAtCursor(refStr, true);
                }}
                className="px-2.5 py-1 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold"
              >
                + Cell
              </button>
              <button
                type="button"
                onClick={() => {
                  const lastRow = Math.max(1, allRows.length);
                  const rangeStr = absLock
                    ? `$${customPickCol}$1:$${customPickCol}$${lastRow}`
                    : `${customPickCol}1:${customPickCol}${lastRow}`;
                  insertAtCursor(rangeStr, true);
                }}
                className="px-2.5 py-1 rounded-md bg-slate-200 hover:bg-slate-300 text-slate-800 text-[11px] font-semibold"
                title={`Insert full column range 1..${Math.max(1, allRows.length)}`}
              >
                + Range (1:{Math.max(1, allRows.length)})
              </button>
            </div>

            {isNumeric ? (
              <input
                ref={(el) => {
                  inputRef.current = el;
                }}
                type="text"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  syncSelection();
                }}
                onSelect={syncSelection}
                onKeyUp={syncSelection}
                onClick={syncSelection}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onSave(draft);
                  }
                }}
                autoFocus
                className="w-full px-3 py-2.5 text-base font-mono font-semibold border border-slate-300 rounded-xl focus:border-[#1976D2] outline-none"
                placeholder="Enter amount or =formula (e.g. =I4*J4, =SUM(...))..."
              />
            ) : (
              <textarea
                ref={(el) => {
                  inputRef.current = el;
                }}
                rows={4}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  syncSelection();
                }}
                onSelect={syncSelection}
                onKeyUp={syncSelection}
                onClick={syncSelection}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    onSave(draft);
                  }
                }}
                autoFocus
                className="w-full px-3 py-2.5 text-sm font-mono border border-slate-300 rounded-xl focus:border-[#1976D2] outline-none resize-y"
                placeholder="Type text or =formula (e.g. =SUMIF($A$1:$A$100, A2, $B$1:$B$100))..."
              />
            )}

            {/* Live Formula Preview */}
            {liveFormulaPreview !== null && (
              <div className="px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase text-emerald-700">
                  Live Result
                </span>
                <span className="text-sm font-mono font-bold text-emerald-900 truncate">
                  {String(liveFormulaPreview)}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between pt-1">
              <button
                type="button"
                onClick={() => setDraft('')}
                className="px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-lg transition"
              >
                Clear
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => onSave(draft)}
                  className="px-4 py-2 text-xs font-bold text-white bg-[#1976D2] hover:bg-[#0D47A1] rounded-lg flex items-center gap-1.5 transition shadow-xs"
                >
                  <Check size={14} />
                  <span>Save</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  },
);

interface DateCalendarOverlayProps {
  colName: string;
  rowIndex: number;
  initialValue: string;
  onSave: (value: string) => void;
  onClose: () => void;
}

function parseInitialDateParts(raw: string): {
  year: number;
  month: number;
  day: number;
  timePart: string;
} {
  const now = new Date();
  const s = (raw || '').trim();
  const match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}:\d{2}))?/);
  if (match) {
    const y = Number(match[1]);
    const m = Number(match[2]) - 1;
    const d = Number(match[3]);
    if (y >= 1970 && y <= 2100 && m >= 0 && m <= 11 && d >= 1 && d <= 31) {
      return { year: y, month: m, day: d, timePart: match[4] || '' };
    }
  }
  return {
    year: now.getFullYear(),
    month: now.getMonth(),
    day: now.getDate(),
    timePart: '',
  };
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const DateCalendarOverlay: React.FC<DateCalendarOverlayProps> = React.memo(
  ({ colName, rowIndex, initialValue, onSave, onClose }) => {
    const parsed = useMemo(() => parseInitialDateParts(initialValue), [initialValue]);
    const [viewYear, setViewYear] = useState(parsed.year);
    const [viewMonth, setViewMonth] = useState(parsed.month);
    const [selectedDateStr, setSelectedDateStr] = useState(() => {
      const p2 = (n: number) => (n < 10 ? `0${n}` : String(n));
      return `${parsed.year}-${p2(parsed.month + 1)}-${p2(parsed.day)}`;
    });
    const [timeStr, setTimeStr] = useState(parsed.timePart);

    useEffect(() => {
      const p = parseInitialDateParts(initialValue);
      const p2 = (n: number) => (n < 10 ? `0${n}` : String(n));
      setViewYear(p.year);
      setViewMonth(p.month);
      setSelectedDateStr(`${p.year}-${p2(p.month + 1)}-${p2(p.day)}`);
      setTimeStr(p.timePart);
    }, [initialValue]);

    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const calendarCells = useMemo(() => {
      const firstDayOfWeek = new Date(viewYear, viewMonth, 1).getDay();
      const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
      const cells: Array<number | null> = [];
      for (let i = 0; i < firstDayOfWeek; i++) cells.push(null);
      for (let d = 1; d <= daysInMonth; d++) cells.push(d);
      return cells;
    }, [viewYear, viewMonth]);

    const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

    const handlePrevMonth = () => {
      if (viewMonth === 0) {
        setViewMonth(11);
        setViewYear((y) => y - 1);
      } else {
        setViewMonth((m) => m - 1);
      }
    };

    const handleNextMonth = () => {
      if (viewMonth === 11) {
        setViewMonth(0);
        setViewYear((y) => y + 1);
      } else {
        setViewMonth((m) => m + 1);
      }
    };

    const handleSelectToday = () => {
      const now = new Date();
      setViewYear(now.getFullYear());
      setViewMonth(now.getMonth());
      const dateOut = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
      setSelectedDateStr(dateOut);
    };

    const handleSave = () => {
      const cleanedDate = selectedDateStr.trim();
      if (!cleanedDate) {
        onSave('');
        return;
      }
      const cleanedTime = timeStr.trim();
      onSave(cleanedTime ? `${cleanedDate} ${cleanedTime}` : cleanedDate);
    };

    return (
      <div
        className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
        onClick={onClose}
      >
        <div
          className="w-full max-w-xs bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="bg-[#0D47A1] text-white px-4 py-3 flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">{colName}</div>
              <div className="text-[11px] text-blue-100">Row #{rowIndex + 1} · Date Picker</div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-full hover:bg-white/15 transition"
              aria-label="Close Calendar"
            >
              <X size={18} />
            </button>
          </div>

          <div className="p-3.5 space-y-3">
            {/* Month Navigation */}
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={handlePrevMonth}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-700"
                aria-label="Previous Month"
              >
                <ChevronLeft size={16} />
              </button>
              <span className="text-xs font-bold text-slate-800">
                {MONTH_NAMES[viewMonth]} {viewYear}
              </span>
              <button
                type="button"
                onClick={handleNextMonth}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-700"
                aria-label="Next Month"
              >
                <ChevronRight size={16} />
              </button>
            </div>

            {/* Weekday headers */}
            <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-bold text-slate-400">
              <span>Su</span>
              <span>Mo</span>
              <span>Tu</span>
              <span>We</span>
              <span>Th</span>
              <span>Fr</span>
              <span>Sa</span>
            </div>

            {/* Day grid */}
            <div className="grid grid-cols-7 gap-1 text-center">
              {calendarCells.map((dayNum, idx) => {
                if (dayNum === null) {
                  return <div key={`empty_${idx}`} className="h-7" />;
                }
                const cellDate = `${viewYear}-${pad2(viewMonth + 1)}-${pad2(dayNum)}`;
                const isActive = selectedDateStr === cellDate;
                return (
                  <button
                    key={cellDate}
                    type="button"
                    onClick={() => setSelectedDateStr(cellDate)}
                    onDoubleClick={() => {
                      const cleanedTime = timeStr.trim();
                      onSave(cleanedTime ? `${cellDate} ${cleanedTime}` : cellDate);
                    }}
                    className={`h-7 rounded-lg text-xs font-semibold transition ${
                      isActive
                        ? 'bg-[#1976D2] text-white shadow-xs'
                        : 'text-slate-700 hover:bg-blue-50'
                    }`}
                  >
                    {dayNum}
                  </button>
                );
              })}
            </div>

            {/* Manual Date + Optional Time */}
            <div className="grid grid-cols-2 gap-2 pt-1">
              <input
                type="text"
                value={selectedDateStr}
                onChange={(e) => setSelectedDateStr(e.target.value)}
                placeholder="YYYY-MM-DD"
                className="px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg focus:border-[#1976D2] outline-none"
              />
              <input
                type="text"
                value={timeStr}
                onChange={(e) => setTimeStr(e.target.value)}
                placeholder="HH:MM (opt)"
                className="px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg focus:border-[#1976D2] outline-none"
              />
            </div>

            <div className="flex items-center justify-between pt-1">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleSelectToday}
                  className="px-2.5 py-1.5 text-[11px] font-bold text-[#0D47A1] bg-blue-50 hover:bg-blue-100 rounded-lg transition"
                >
                  Today
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedDateStr('');
                    setTimeStr('');
                  }}
                  className="px-2 py-1.5 text-[11px] font-semibold text-slate-500 hover:bg-slate-100 rounded-lg transition"
                >
                  Clear
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  className="px-3.5 py-1.5 text-xs font-bold text-white bg-[#1976D2] hover:bg-[#0D47A1] rounded-lg flex items-center gap-1 transition shadow-xs"
                >
                  <Check size={14} />
                  <span>Save</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  },
);

export const TableView: React.FC<TableViewProps> = React.memo(
  ({
    bot,
    onBack,
    onUpdateBot,
    onOpenColumnProperties,
    onOpenLiveTester,
    onOpenFilterModal,
    onOpenPivotGraph,
    onOpenReports,
    onOpenBotSettings,
    onExportCsv,
    onAddColumn,
  }) => {
    const [editingCell, setEditingCell] = useState<{ rowId: string; colId: string } | null>(null);
    const [activeCell, setActiveCell] = useState<{ rowId: string; colId: string } | null>(null);
    const [writePadTarget, setWritePadTarget] = useState<{
      rowId: string;
      colId: string;
      initialValue: string;
      rowIndex: number;
      colIndex: number;
    } | null>(null);
    const [formulaPickTarget, setFormulaPickTarget] = useState<{
      rowId: string;
      colId: string;
      rowIndex: number;
      colIndex: number;
      draft: string;
      absLock: boolean;
      rangeMode: boolean;
      rangeAnchor: string | null;
    } | null>(null);
    const [datePickerTarget, setDatePickerTarget] = useState<{
      rowId: string;
      colId: string;
      initialValue: string;
      rowIndex: number;
    } | null>(null);
    const [rowContextMenu, setRowContextMenu] = useState<{
      rowId: string;
      colId: string | null;
      rowIndex: number;
      x: number;
      y: number;
    } | null>(null);
    const [fillDragState, setFillDragState] = useState<{
      sourceRowId: string;
      sourceColId: string;
      sourceRowIdx: number;
      sourceColIdx: number;
      targetRowIdx: number;
      targetColIdx: number;
    } | null>(null);
    const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
    const [searchQuery, setSearchQuery] = useState('');
    const deferredSearchQuery = useDeferredValue(searchQuery);
    const [isSearchVisible, setIsSearchVisible] = useState(false);
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [confirmClearAll, setConfirmClearAll] = useState(false);
    const [isEditingTitle, setIsEditingTitle] = useState(false);
    const [titleValue, setTitleValue] = useState(bot.name);
    const [customRowColor, setCustomRowColor] = useState('#FFF9C4');
    const [copiedCell, setCopiedCell] = useState<{
      value: string;
      sourceRowIdx: number;
      sourceColIdx: number;
    } | null>(null);
    const [parsedWorkbook, setParsedWorkbook] = useState<ParsedWorkbookData | null>(null);
    const [isParsingFile, setIsParsingFile] = useState(false);
    const [parseStatusLabel, setParseStatusLabel] = useState('');
    const [isImportingRows, setIsImportingRows] = useState(false);
    const [importProgress, setImportProgress] = useState<{
      done: number;
      total: number;
      label: string;
    } | null>(null);
    const [importError, setImportError] = useState<string | null>(null);
    const [importNotice, setImportNotice] = useState<{
      tone: 'success' | 'warning' | 'error';
      text: string;
    } | null>(null);
    const [virtualViewport, setVirtualViewport] = useState<{
      scrollTop: number;
      viewportH: number;
    }>({ scrollTop: 0, viewportH: 720 });

    const rowSeqRef = useRef(0);
    const botRef = useRef(bot);
    botRef.current = bot;
    const fillDragRef = useRef(fillDragState);
    fillDragRef.current = fillDragState;
    const contextMenuRef = useRef<HTMLDivElement | null>(null);
    const tableScrollContainerRef = useRef<HTMLDivElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const scrollRafRef = useRef<number | null>(null);

    // Reset transient selection/editors when switching to a different bot table
    useEffect(() => {
      setEditingCell(null);
      setActiveCell(null);
      setWritePadTarget(null);
      setFormulaPickTarget(null);
      setDatePickerTarget(null);
      setRowContextMenu(null);
      setFillDragState(null);
      setSelectedRowIds(new Set());
      setShowMoreMenu(false);
      setConfirmClearAll(false);
      setIsEditingTitle(false);
      setTitleValue(bot.name);
      setParsedWorkbook(null);
      setImportError(null);
      setImportProgress(null);
      setImportNotice(null);
      setVirtualViewport({ scrollTop: 0, viewportH: 720 });
    }, [bot.id]);

    useEffect(() => {
      if (!importNotice || importNotice.tone === 'error') return;
      const t = window.setTimeout(() => setImportNotice(null), 6500);
      return () => window.clearTimeout(t);
    }, [importNotice]);

    useEffect(() => {
      return () => {
        if (scrollRafRef.current !== null) {
          window.cancelAnimationFrame(scrollRafRef.current);
        }
      };
    }, []);

    const handleTriggerExcelImport = useCallback(() => {
      setShowMoreMenu(false);
      setImportError(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
        fileInputRef.current.click();
      }
    }, []);

    const handleExcelFileSelected = useCallback(
      async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const lower = file.name.toLowerCase();
        setIsParsingFile(true);
        setImportError(null);
        setImportNotice(null);
        setParseStatusLabel(`Opening ${file.name}...`);

        try {
          let parsed: ParsedWorkbookData;
          if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) {
            parsed = await parseXlsxFileLossless(file, (lbl) => setParseStatusLabel(lbl));
          } else if (lower.endsWith('.tsv')) {
            parsed = await parseDelimitedFileLossless(file, true, (lbl) =>
              setParseStatusLabel(lbl),
            );
          } else if (lower.endsWith('.csv') || lower.endsWith('.txt')) {
            parsed = await parseDelimitedFileLossless(file, false, (lbl) =>
              setParseStatusLabel(lbl),
            );
          } else if (
            lower.endsWith('.xls') ||
            lower.endsWith('.xlsb') ||
            lower.endsWith('.ods')
          ) {
            parsed = await parseWithGlobalXlsxIfAvailable(file, (lbl) =>
              setParseStatusLabel(lbl),
            );
          } else {
            throw new Error(
              'Unsupported file format. Please choose an Excel (.xlsx / .xlsm), .csv, or .tsv file.',
            );
          }
          setParsedWorkbook(parsed);
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Failed to read the selected Excel file.';
          setImportNotice({ tone: 'error', text: msg });
        } finally {
          setIsParsingFile(false);
          setParseStatusLabel('');
        }
      },
      [],
    );

    const handleConfirmExcelImport = useCallback(
      async (opts: {
        sheetIndex: number;
        mode: 'replace' | 'append';
        firstRowIsHeader: boolean;
      }) => {
        if (!parsedWorkbook) return;
        const sheet = parsedWorkbook.sheets[opts.sheetIndex] || parsedWorkbook.sheets[0];
        if (!sheet || sheet.colCount === 0) {
          setImportError('The selected sheet has no columns to import.');
          return;
        }

        setIsImportingRows(true);
        setImportError(null);
        const startRow = opts.firstRowIsHeader ? 1 : 0;
        const totalDataRows = Math.max(0, sheet.rowCount - startRow);
        setImportProgress({
          done: 0,
          total: totalDataRows,
          label: `Preparing ${sheet.colCount.toLocaleString()} columns & ${totalDataRows.toLocaleString()} rows...`,
        });

        try {
          const currentBot = botRef.current;
          const stamp = Date.now();
          let nextColumns: ColumnDef[];
          let baseRows: BotRow[];
          let appendRowOffset = 0;

          if (opts.mode === 'replace') {
            nextColumns = new Array<ColumnDef>(sheet.colCount);
            const headerRow = opts.firstRowIsHeader && sheet.grid.length > 0 ? sheet.grid[0] : null;
            for (let c = 0; c < sheet.colCount; c++) {
              // Preserve exact header text verbatim without renaming or dropping empty columns
              const exactHeader = headerRow ? headerRow[c] ?? '' : '';
              nextColumns[c] = makeImportedColumnDef(`col_imp_${stamp}_${c}`, exactHeader);
            }
            baseRows = [];
          } else {
            nextColumns = currentBot.columns.slice();
            const headerRow = opts.firstRowIsHeader && sheet.grid.length > 0 ? sheet.grid[0] : null;
            for (let c = nextColumns.length; c < sheet.colCount; c++) {
              const exactHeader = headerRow ? headerRow[c] ?? '' : '';
              nextColumns.push(makeImportedColumnDef(`col_imp_${stamp}_${c}`, exactHeader));
            }
            baseRows = currentBot.rows.slice();
            appendRowOffset = baseRows.length;
          }

          const importedRows: BotRow[] = new Array<BotRow>(totalDataRows);
          const CHUNK_SIZE = 500;
          const colCount = sheet.colCount;
          const colIds = nextColumns.map((col) => col.id);

          for (let i = 0; i < totalDataRows; i += CHUNK_SIZE) {
            const end = Math.min(totalDataRows, i + CHUNK_SIZE);
            for (let idx = i; idx < end; idx++) {
              const sourceRow = sheet.grid[startRow + idx];
              rowSeqRef.current += 1;
              const nextRow: BotRow = {
                id: `xlr_${stamp}_${idx}_${rowSeqRef.current}`,
              };
              for (let c = 0; c < colCount; c++) {
                const rawCell = sourceRow ? sourceRow[c] ?? '' : '';
                if (rawCell.trim().startsWith('=')) {
                  let expr = rawCell.trim();
                  if (opts.mode === 'replace') {
                    if (opts.firstRowIsHeader) {
                      expr = shiftExcelFormulaForHeaderOffset(expr);
                    }
                  } else {
                    const rowDelta = appendRowOffset - (opts.firstRowIsHeader ? 1 : 0);
                    if (rowDelta !== 0) {
                      expr = shiftFormulaReferences(expr, rowDelta, 0);
                    }
                  }
                  nextRow[colIds[c]] = expr;
                } else {
                  // Keep exact text, leading zeros, Amharic/Unicode, dates, and whitespace untouched
                  nextRow[colIds[c]] = rawCell;
                }
              }
              importedRows[idx] = nextRow;
            }
            setImportProgress({
              done: end,
              total: totalDataRows,
              label: `Importing rows (${end.toLocaleString()} / ${totalDataRows.toLocaleString()})...`,
            });
            await yieldToMainThread();
          }

          const nextRows = baseRows.length > 0 ? baseRows.concat(importedRows) : importedRows;
          const updatedBot: BotTable = {
            ...currentBot,
            columns: nextColumns,
            rows: nextRows,
            updatedAt: new Date().toISOString(),
          };

          // Measure payload safely without failing the import if browser storage warns later
          let payloadBytes = 0;
          try {
            payloadBytes = JSON.stringify(updatedBot).length;
          } catch {
            payloadBytes = 0;
          }

          setSelectedRowIds(new Set());
          setEditingCell(null);
          setActiveCell(null);
          setWritePadTarget(null);
          setFormulaPickTarget(null);
          setDatePickerTarget(null);

          // Defer state commit by one animation frame so the progress UI paints cleanly first
          await new Promise<void>((resolve) => {
            window.requestAnimationFrame(() => resolve());
          });

          try {
            onUpdateBot(updatedBot);
          } catch (persistErr) {
            const pMsg =
              persistErr instanceof Error
                ? persistErr.message
                : 'Persistence warning while saving imported table.';
            setImportNotice({
              tone: 'warning',
              text: `Imported ${totalDataRows.toLocaleString()} rows (${sheet.colCount} cols), but storage reported: ${pMsg}`,
            });
            setParsedWorkbook(null);
            return;
          }

          setParsedWorkbook(null);
          if (payloadBytes > 4 * 1024 * 1024) {
            setImportNotice({
              tone: 'warning',
              text: `Imported all ${totalDataRows.toLocaleString()} rows × ${sheet.colCount} cols (~${(
                payloadBytes /
                (1024 * 1024)
              ).toFixed(1)} MB). Sync with Supabase to avoid browser localStorage quota limits.`,
            });
          } else {
            setImportNotice({
              tone: 'success',
              text: `Imported ${totalDataRows.toLocaleString()} rows × ${sheet.colCount} columns exactly from "${sheet.name}".`,
            });
          }
        } catch (err) {
          setImportError(
            err instanceof Error ? err.message : 'Failed to import Excel rows.',
          );
        } finally {
          setIsImportingRows(false);
          setImportProgress(null);
        }
      },
      [parsedWorkbook, onUpdateBot],
    );

    const handleTableScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
      const target = e.currentTarget;
      const nextTop = target.scrollTop;
      const nextH = target.clientHeight;
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        setVirtualViewport((prev) =>
          Math.abs(prev.scrollTop - nextTop) < 16 && Math.abs(prev.viewportH - nextH) < 16
            ? prev
            : { scrollTop: nextTop, viewportH: nextH },
        );
      });
    }, []);

    // Close row context menu only on outside pointerdown or Escape (prevents mobile long-press ghost click from closing immediately)
    useEffect(() => {
      if (!rowContextMenu) return;
      const onPointerDown = (e: PointerEvent) => {
        if (
          contextMenuRef.current &&
          contextMenuRef.current.contains(e.target as Node)
        ) {
          return;
        }
        setRowContextMenu(null);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setRowContextMenu(null);
      };
      window.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('keydown', onKey);
      return () => {
        window.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('keydown', onKey);
      };
    }, [rowContextMenu]);

    // Precompute column metadata & style objects once per columns change
    const columnMetas = useMemo<PreparedColumnMeta[]>(() => {
      return bot.columns.map((col) => {
        const isAmount = col.type === 'amount';
        const isNumber = col.type === 'number';
        const isNumeric = isAmount || isNumber;
        const isCheckbox = col.type === 'checkbox';
        const isDate = col.type === 'date';
        const isFormula = col.type === 'formula';
        const symbol = col.currency && col.currency !== 'None' ? col.currency : '';
        const decimals = col.decimals !== undefined ? col.decimals : 2;
        return {
          col,
          isAmount,
          isNumber,
          isNumeric,
          isCheckbox,
          isDate,
          isFormula,
          symbol,
          decimals,
          widthStyle: { minWidth: `${Math.round(130 * col.widthMultiplier)}px` },
          cellStyle: {
            textAlign: col.style.align || 'left',
            backgroundColor:
              col.style.bgColor && col.style.bgColor !== '#FFFFFF'
                ? col.style.bgColor
                : undefined,
          },
          spanStyle: {
            color: isAmount ? '#E65100' : col.style.color || '#1E293B',
            fontWeight: col.style.bold || isAmount ? 700 : 400,
            fontStyle: col.style.italic ? 'italic' : 'normal',
          },
        };
      });
    }, [bot.columns]);

    const colMetaById = useMemo(() => {
      const map = new Map<string, PreparedColumnMeta>();
      for (let i = 0; i < columnMetas.length; i++) {
        map.set(columnMetas[i].col.id, columnMetas[i]);
      }
      return map;
    }, [columnMetas]);

    const colIndexById = useMemo(() => {
      const map = new Map<string, number>();
      for (let i = 0; i < bot.columns.length; i++) {
        map.set(bot.columns[i].id, i);
      }
      return map;
    }, [bot.columns]);

    const numericColumns = useMemo(
      () => bot.columns.filter((c) => c.type === 'amount' || c.type === 'number'),
      [bot.columns],
    );

    const hasFormulasInNumericCols = useMemo(
      () => hasAnyFormulaInRows(bot.rows, numericColumns),
      [bot.rows, numericColumns],
    );

    // Incremental / cached columnSums so non-numeric edits, add-row, or single-cell numeric edits avoid scanning all rows
    const sumCacheRef = useRef<{
      botId: string;
      columnsRef: ColumnDef[];
      rowsRef: BotRow[];
      sums: Record<string, number>;
    } | null>(null);
    const pendingSumDeltaRef = useRef<{
      nextRowsRef: BotRow[] | null;
      reuseSums?: Record<string, number>;
    } | null>(null);

    const columnSums = useMemo(() => {
      const pending = pendingSumDeltaRef.current;
      if (
        pending &&
        pending.nextRowsRef === bot.rows &&
        pending.reuseSums &&
        sumCacheRef.current &&
        sumCacheRef.current.botId === bot.id &&
        sumCacheRef.current.columnsRef === bot.columns
      ) {
        pendingSumDeltaRef.current = null;
        sumCacheRef.current = {
          botId: bot.id,
          columnsRef: bot.columns,
          rowsRef: bot.rows,
          sums: pending.reuseSums,
        };
        return pending.reuseSums;
      }

      if (
        sumCacheRef.current &&
        sumCacheRef.current.botId === bot.id &&
        sumCacheRef.current.columnsRef === bot.columns &&
        sumCacheRef.current.rowsRef === bot.rows
      ) {
        return sumCacheRef.current.sums;
      }

      const fresh = computeAllColumnSums(bot.rows, numericColumns, bot.columns);
      sumCacheRef.current = {
        botId: bot.id,
        columnsRef: bot.columns,
        rowsRef: bot.rows,
        sums: fresh,
      };
      return fresh;
    }, [bot.id, bot.columns, bot.rows, numericColumns]);

    // Filter rows only when a search query exists; otherwise reuse bot.rows directly
    const visibleRows = useMemo(() => {
      const q = deferredSearchQuery.trim().toLowerCase();
      if (!q) return bot.rows;
      return bot.rows.filter((row) => {
        for (let i = 0; i < bot.columns.length; i++) {
          const val = row[bot.columns[i].id];
          if (val !== undefined && val !== null && String(val).toLowerCase().includes(q)) {
            return true;
          }
        }
        return false;
      });
    }, [bot.rows, bot.columns, deferredSearchQuery]);

    const rowIndexById = useMemo(() => {
      const map = new Map<string, number>();
      for (let i = 0; i < bot.rows.length; i++) {
        map.set(bot.rows[i].id, i);
      }
      return map;
    }, [bot.rows]);

    // Row-level cell commit: updates ONLY the targeted row object reference;
    // preserves =formulas in all column types and updates columnSums cleanly.
    const commitRowCellUpdate = useCallback(
      (rowId: string, colId: string, rawVal: string | boolean) => {
        const currentBot = botRef.current;
        const meta = colMetaById.get(colId);
        const rowIdx = rowIndexById.get(rowId);
        if (rowIdx === undefined) return;
        const targetRow = currentBot.rows[rowIdx];
        if (!targetRow) return;

        let parsedVal: string | number | boolean;
        if (typeof rawVal === 'boolean') {
          parsedVal = rawVal;
        } else {
          const trimmed = rawVal.replace(/\u00A0/g, ' ').trim();
          if (trimmed.startsWith('=')) {
            parsedVal = trimmed;
          } else if (meta && meta.isNumeric) {
            if (trimmed === '') {
              parsedVal = 0;
            } else {
              const strictNum = parseStrictNumeric(trimmed);
              parsedVal = strictNum !== null ? strictNum : parseNumericValue(trimmed);
            }
          } else {
            parsedVal = rawVal;
          }
        }

        const prevVal = targetRow[colId];
        if (prevVal === parsedVal) return;

        const nextRow: BotRow = { ...targetRow, [colId]: parsedVal };
        const nextRows = currentBot.rows.slice();
        nextRows[rowIdx] = nextRow;

        const isNewFormula = typeof parsedVal === 'string' && parsedVal.startsWith('=');
        const wasFormula = typeof prevVal === 'string' && prevVal.trim().startsWith('=');

        // O(1) incremental footer sum update when no numeric column contains formula expressions
        if (
          !hasFormulasInNumericCols &&
          !isNewFormula &&
          !wasFormula &&
          sumCacheRef.current &&
          sumCacheRef.current.rowsRef === currentBot.rows
        ) {
          if (meta && meta.isNumeric) {
            const delta = parseNumericValue(parsedVal) - parseNumericValue(prevVal);
            if (delta !== 0) {
              pendingSumDeltaRef.current = {
                nextRowsRef: nextRows,
                reuseSums: {
                  ...sumCacheRef.current.sums,
                  [colId]: (sumCacheRef.current.sums[colId] || 0) + delta,
                },
              };
            } else {
              pendingSumDeltaRef.current = {
                nextRowsRef: nextRows,
                reuseSums: sumCacheRef.current.sums,
              };
            }
          } else {
            pendingSumDeltaRef.current = {
              nextRowsRef: nextRows,
              reuseSums: sumCacheRef.current.sums,
            };
          }
        }

        evalCacheByRows.delete(currentBot.rows);
        evalCacheByRows.delete(nextRows);
        onUpdateBot({
          ...currentBot,
          rows: nextRows,
          updatedAt: new Date().toISOString(),
        });
      },
      [colMetaById, rowIndexById, hasFormulasInNumericCols, onUpdateBot],
    );

    const handleFillFormula = useCallback(
      (
        sourceRowId: string,
        sourceColId: string,
        targetRowId: string,
        targetColId: string,
      ) => {
        const current = botRef.current;
        const sourceRowIndex = rowIndexById.get(sourceRowId);
        const targetRowIndex = rowIndexById.get(targetRowId);
        const sourceColIndex = current.columns.findIndex((c) => c.id === sourceColId);
        const targetColIndex = current.columns.findIndex((c) => c.id === targetColId);
        if (
          sourceRowIndex === undefined ||
          targetRowIndex === undefined ||
          sourceColIndex < 0 ||
          targetColIndex < 0
        ) {
          return;
        }
        if (sourceRowIndex === targetRowIndex && sourceColIndex === targetColIndex) return;

        const sourceVal = current.rows[sourceRowIndex]?.[sourceColId];
        if (sourceVal === undefined || sourceVal === null || String(sourceVal).trim() === '') {
          return;
        }

        const isFormula = typeof sourceVal === 'string' && sourceVal.trim().startsWith('=');
        const parsedDate = !isFormula ? parseSeriesDate(sourceVal) : null;
        const parsedNum = !isFormula && !parsedDate ? parseSeriesNumber(sourceVal) : null;

        const minR = Math.min(sourceRowIndex, targetRowIndex);
        const maxR = Math.max(sourceRowIndex, targetRowIndex);
        const minC = Math.min(sourceColIndex, targetColIndex);
        const maxC = Math.max(sourceColIndex, targetColIndex);

        const dragDown = targetRowIndex >= sourceRowIndex;
        const dragRight = targetColIndex >= sourceColIndex;

        // Detect 2-cell pattern step along row and column axes
        let numRowStep = 1;
        let numColStep = 1;
        let numRowStepDecimals = 0;
        let numColStepDecimals = 0;
        if (parsedNum) {
          const adjRowIdx = dragDown ? sourceRowIndex - 1 : sourceRowIndex + 1;
          const adjRowNum =
            adjRowIdx >= 0 && adjRowIdx < current.rows.length
              ? parseSeriesNumber(current.rows[adjRowIdx]?.[sourceColId])
              : null;
          if (adjRowNum) {
            const rawStep = dragDown
              ? parsedNum.value - adjRowNum.value
              : adjRowNum.value - parsedNum.value;
            numRowStep = Math.round(rawStep * 1e10) / 1e10;
            numRowStepDecimals = Math.max(adjRowNum.decimals, countDecimalPlaces(numRowStep));
          }

          const adjColIdx = dragRight ? sourceColIndex - 1 : sourceColIndex + 1;
          const adjCol =
            adjColIdx >= 0 && adjColIdx < current.columns.length
              ? current.columns[adjColIdx]
              : undefined;
          const adjColNum = adjCol
            ? parseSeriesNumber(current.rows[sourceRowIndex]?.[adjCol.id])
            : null;
          if (adjColNum) {
            const rawStep = dragRight
              ? parsedNum.value - adjColNum.value
              : adjColNum.value - parsedNum.value;
            numColStep = Math.round(rawStep * 1e10) / 1e10;
            numColStepDecimals = Math.max(adjColNum.decimals, countDecimalPlaces(numColStep));
          }
        }

        let dateRowDayStep = 1;
        let dateColDayStep = 1;
        if (parsedDate) {
          const adjRowIdx = dragDown ? sourceRowIndex - 1 : sourceRowIndex + 1;
          const adjRowDate =
            adjRowIdx >= 0 && adjRowIdx < current.rows.length
              ? parseSeriesDate(current.rows[adjRowIdx]?.[sourceColId])
              : null;
          if (adjRowDate) {
            const diffDays = dragDown
              ? Math.round((parsedDate.utcMs - adjRowDate.utcMs) / 86400000)
              : Math.round((adjRowDate.utcMs - parsedDate.utcMs) / 86400000);
            if (Number.isFinite(diffDays)) dateRowDayStep = diffDays;
          }

          const adjColIdx = dragRight ? sourceColIndex - 1 : sourceColIndex + 1;
          const adjCol =
            adjColIdx >= 0 && adjColIdx < current.columns.length
              ? current.columns[adjColIdx]
              : undefined;
          const adjColDate = adjCol
            ? parseSeriesDate(current.rows[sourceRowIndex]?.[adjCol.id])
            : null;
          if (adjColDate) {
            const diffDays = dragRight
              ? Math.round((parsedDate.utcMs - adjColDate.utcMs) / 86400000)
              : Math.round((adjColDate.utcMs - parsedDate.utcMs) / 86400000);
            if (Number.isFinite(diffDays)) dateColDayStep = diffDays;
          }
        }

        let formulaRowDayStep = 1;
        let formulaColDayStep = 1;
        if (isFormula && typeof sourceVal === 'string') {
          const srcFilterDates = extractFilterFormulaDates(sourceVal);
          if (srcFilterDates.length > 0) {
            const adjRowIdx = dragDown ? sourceRowIndex - 1 : sourceRowIndex + 1;
            const adjRowVal =
              adjRowIdx >= 0 && adjRowIdx < current.rows.length
                ? current.rows[adjRowIdx]?.[sourceColId]
                : undefined;
            if (typeof adjRowVal === 'string' && adjRowVal.trim().startsWith('=')) {
              const adjRowDates = extractFilterFormulaDates(adjRowVal);
              if (adjRowDates.length === srcFilterDates.length) {
                const diff = dragDown
                  ? Math.round((srcFilterDates[0].utcMs - adjRowDates[0].utcMs) / 86400000)
                  : Math.round((adjRowDates[0].utcMs - srcFilterDates[0].utcMs) / 86400000);
                if (
                  diff !== 0 &&
                  srcFilterDates.every(
                    (sd, idx) =>
                      (dragDown
                        ? Math.round((sd.utcMs - adjRowDates[idx].utcMs) / 86400000)
                        : Math.round((adjRowDates[idx].utcMs - sd.utcMs) / 86400000)) === diff,
                  )
                ) {
                  formulaRowDayStep = diff;
                }
              }
            }

            const adjColIdx = dragRight ? sourceColIndex - 1 : sourceColIndex + 1;
            const adjCol =
              adjColIdx >= 0 && adjColIdx < current.columns.length
                ? current.columns[adjColIdx]
                : undefined;
            const adjColVal = adjCol ? current.rows[sourceRowIndex]?.[adjCol.id] : undefined;
            if (typeof adjColVal === 'string' && adjColVal.trim().startsWith('=')) {
              const adjColDates = extractFilterFormulaDates(adjColVal);
              if (adjColDates.length === srcFilterDates.length) {
                const diff = dragRight
                  ? Math.round((srcFilterDates[0].utcMs - adjColDates[0].utcMs) / 86400000)
                  : Math.round((adjColDates[0].utcMs - srcFilterDates[0].utcMs) / 86400000);
                if (
                  diff !== 0 &&
                  srcFilterDates.every(
                    (sd, idx) =>
                      (dragRight
                        ? Math.round((sd.utcMs - adjColDates[idx].utcMs) / 86400000)
                        : Math.round((adjColDates[idx].utcMs - sd.utcMs) / 86400000)) === diff,
                  )
                ) {
                  formulaColDayStep = diff;
                }
              }
            }
          }
        }

        const targetRowIndices: number[] = [];
        for (let r = minR; r <= maxR; r++) {
          targetRowIndices.push(r);
        }

        const sumifAdaptPlan =
          isFormula && typeof sourceVal === 'string'
            ? buildAdaptedSumifPlan(
                sourceVal,
                sourceRowIndex,
                sourceColIndex,
                current.columns,
                current.rows,
                targetRowIndices,
              )
            : [];

        const nextRows = current.rows.slice();
        for (let r = minR; r <= maxR; r++) {
          const baseRow = nextRows[r];
          if (!baseRow) continue;
          let updatedRow: BotRow | null = null;
          const dr = r - sourceRowIndex;
          for (let c = minC; c <= maxC; c++) {
            if (r === sourceRowIndex && c === sourceColIndex) continue;
            const col = current.columns[c];
            if (!col) continue;
            const dc = c - sourceColIndex;

            let nextCellVal: unknown;
            if (isFormula) {
              const filterDayOffset = dr * formulaRowDayStep + dc * formulaColDayStep;
              if (sumifAdaptPlan.length > 0 && typeof sourceVal === 'string') {
                nextCellVal = applyAdaptedSumifPlan(
                  sourceVal,
                  sumifAdaptPlan,
                  r,
                  dr,
                  dc,
                  filterDayOffset,
                  current.columns,
                  current.rows,
                );
              } else {
                nextCellVal = shiftFormulaReferences(sourceVal, dr, dc, {
                  advanceFilterDates: true,
                  filterDayOffset,
                });
              }
            } else if (parsedDate) {
              const dayOffset = dr * dateRowDayStep + dc * dateColDayStep;
              nextCellVal = formatSeriesDate(parsedDate, dayOffset);
            } else if (parsedNum) {
              const nextVal = parsedNum.value + dr * numRowStep + dc * numColStep;
              const targetIsNumericCol = col.type === 'number' || col.type === 'amount';
              const stepDec = Math.max(
                dr !== 0 ? numRowStepDecimals : 0,
                dc !== 0 ? numColStepDecimals : 0,
              );
              nextCellVal = formatSeriesNumber(
                nextVal,
                parsedNum,
                stepDec,
                targetIsNumericCol,
              );
            } else {
              nextCellVal = sourceVal;
            }
            updatedRow = { ...(updatedRow || baseRow), [col.id]: nextCellVal };
          }
          if (updatedRow) {
            nextRows[r] = updatedRow;
          }
        }
        pendingSumDeltaRef.current = null;
        evalCacheByRows.delete(current.rows);
        evalCacheByRows.delete(nextRows);
        onUpdateBot({
          ...current,
          rows: nextRows,
          updatedAt: new Date().toISOString(),
        });
      },
      [rowIndexById, onUpdateBot],
    );

    // Handle pointer fill-handle drag across cells (down, right, or 2D) with smooth edge auto-scroll
    useEffect(() => {
      if (!fillDragState) return;
      let latestX: number | null = null;
      let latestY: number | null = null;
      let rafId = 0;

      const updateTargetFromPoint = (clientX: number, clientY: number) => {
        const container = tableScrollContainerRef.current;
        let sampleX = clientX;
        let sampleY = clientY;
        if (container) {
          const rect = container.getBoundingClientRect();
          sampleX = Math.max(rect.left + 52, Math.min(clientX, rect.right - 6));
          sampleY = Math.max(rect.top + 44, Math.min(clientY, rect.bottom - 6));
        }
        const el = document.elementFromPoint(sampleX, sampleY);
        const td = el?.closest('td[data-cell-row-idx]') as HTMLElement | null;
        if (!td) return;
        const rIdx = Number(td.getAttribute('data-cell-row-idx'));
        const cIdx = Number(td.getAttribute('data-cell-col-idx'));
        if (Number.isNaN(rIdx) || Number.isNaN(cIdx)) return;

        setFillDragState((prev) => {
          if (!prev) return null;
          if (rIdx === prev.targetRowIdx && cIdx === prev.targetColIdx) return prev;
          return { ...prev, targetRowIdx: rIdx, targetColIdx: cIdx };
        });
      };

      const stepAutoScroll = () => {
        const container = tableScrollContainerRef.current;
        if (container && latestX !== null && latestY !== null) {
          const rect = container.getBoundingClientRect();
          const edge = 48;
          let dx = 0;
          let dy = 0;

          if (latestY > rect.bottom - edge) {
            const dist = latestY - (rect.bottom - edge);
            dy = Math.min(20, Math.max(4, Math.round(dist / 3)));
          } else if (latestY < rect.top + edge && container.scrollTop > 0) {
            const dist = rect.top + edge - latestY;
            dy = -Math.min(20, Math.max(4, Math.round(dist / 3)));
          }

          if (latestX > rect.right - edge) {
            const dist = latestX - (rect.right - edge);
            dx = Math.min(20, Math.max(4, Math.round(dist / 3)));
          } else if (latestX < rect.left + 96 && container.scrollLeft > 0) {
            const dist = rect.left + 96 - latestX;
            dx = -Math.min(20, Math.max(4, Math.round(dist / 3)));
          }

          if (dx !== 0 || dy !== 0) {
            if (dx !== 0) container.scrollLeft += dx;
            if (dy !== 0) container.scrollTop += dy;
            updateTargetFromPoint(latestX, latestY);
          }
        }
        rafId = window.requestAnimationFrame(stepAutoScroll);
      };

      rafId = window.requestAnimationFrame(stepAutoScroll);

      const onPointerMove = (e: PointerEvent) => {
        latestX = e.clientX;
        latestY = e.clientY;
        updateTargetFromPoint(e.clientX, e.clientY);
      };

      const onTouchMove = (e: TouchEvent) => {
        if (e.cancelable) e.preventDefault();
      };

      const onPointerUp = (e: PointerEvent) => {
        const finalState = fillDragRef.current;
        setFillDragState(null);
        if (!finalState) return;
        let resolvedRowIdx = finalState.targetRowIdx;
        let resolvedColIdx = finalState.targetColIdx;
        if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
          const container = tableScrollContainerRef.current;
          let sampleX = e.clientX;
          let sampleY = e.clientY;
          if (container) {
            const rect = container.getBoundingClientRect();
            sampleX = Math.max(rect.left + 52, Math.min(e.clientX, rect.right - 6));
            sampleY = Math.max(rect.top + 44, Math.min(e.clientY, rect.bottom - 6));
          }
          const el = document.elementFromPoint(sampleX, sampleY);
          const td = el?.closest('td[data-cell-row-idx]') as HTMLElement | null;
          if (td) {
            const rIdx = Number(td.getAttribute('data-cell-row-idx'));
            const cIdx = Number(td.getAttribute('data-cell-col-idx'));
            if (!Number.isNaN(rIdx) && !Number.isNaN(cIdx)) {
              resolvedRowIdx = rIdx;
              resolvedColIdx = cIdx;
            }
          }
        }
        const targetRow = botRef.current.rows[resolvedRowIdx];
        const targetCol = botRef.current.columns[resolvedColIdx];
        if (!targetRow || !targetCol) return;
        handleFillFormula(
          finalState.sourceRowId,
          finalState.sourceColId,
          targetRow.id,
          targetCol.id,
        );
      };

      const onPointerCancel = () => {
        setFillDragState(null);
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('touchmove', onTouchMove, { passive: false });
      window.addEventListener('pointerup', onPointerUp, { once: true });
      window.addEventListener('pointercancel', onPointerCancel, { once: true });
      return () => {
        window.cancelAnimationFrame(rafId);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('touchmove', onTouchMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
      };
    }, [Boolean(fillDragState), handleFillFormula]);

    const handleStartFillDrag = useCallback(
      (
        sourceRowId: string,
        sourceColId: string,
        sourceRowIdx: number,
        sourceColIdx: number,
      ) => {
        setFillDragState({
          sourceRowId,
          sourceColId,
          sourceRowIdx,
          sourceColIdx,
          targetRowIdx: sourceRowIdx,
          targetColIdx: sourceColIdx,
        });
      },
      [],
    );

    const handleActivateCell = useCallback(
      (rowId: string, colId: string, clickedRowIdx: number, clickedColIdx: number) => {
        // If user is in interactive "Pick Cell on Sheet" formula mode, insert cell ref instead of opening inline edit!
        if (formulaPickTarget) {
          const colLetter = colIndexToLetters(clickedColIdx + 1);
          const singleRef = formulaPickTarget.absLock
            ? `$${colLetter}$${clickedRowIdx + 1}`
            : `${colLetter}${clickedRowIdx + 1}`;

          setFormulaPickTarget((prev) => {
            if (!prev) return null;
            const ensureEq = (s: string) => (s.trim().startsWith('=') ? s : `=${s}`);
            if (prev.rangeMode) {
              if (!prev.rangeAnchor) {
                return { ...prev, rangeAnchor: singleRef };
              }
              const rangeRef = `${prev.rangeAnchor}:${singleRef}`;
              return {
                ...prev,
                draft: `${ensureEq(prev.draft)}${rangeRef}`,
                rangeAnchor: null,
              };
            }
            return {
              ...prev,
              draft: `${ensureEq(prev.draft)}${singleRef}`,
            };
          });
          return;
        }

        const currentBot = botRef.current;
        const meta = colMetaById.get(colId);
        const rowIdx = rowIndexById.get(rowId);
        if (rowIdx === undefined) return;
        const row = currentBot.rows[rowIdx];
        if (!row) return;

        setActiveCell({ rowId, colId });

        const currentVal = row[colId];
        const strVal =
          currentVal !== undefined && currentVal !== null ? String(currentVal) : '';

        if (meta && meta.isDate) {
          setEditingCell(null);
          setWritePadTarget(null);
          setDatePickerTarget({
            rowId,
            colId,
            initialValue: strVal,
            rowIndex: rowIdx,
          });
          return;
        }

        setDatePickerTarget(null);
        setWritePadTarget(null);
        setEditingCell({ rowId, colId });
      },
      [formulaPickTarget, colMetaById, rowIndexById],
    );

    const handleOpenWritePadCell = useCallback(
      (rowId: string, colId: string, draftOverride?: string) => {
        const currentBot = botRef.current;
        const rowIdx = rowIndexById.get(rowId);
        const colIdx = colIndexById.get(colId) ?? 0;
        if (rowIdx === undefined) return;
        const row = currentBot.rows[rowIdx];
        if (!row) return;

        const val =
          draftOverride !== undefined
            ? draftOverride
            : row[colId] !== undefined && row[colId] !== null
            ? String(row[colId])
            : '';

        setEditingCell(null);
        setDatePickerTarget(null);
        setFormulaPickTarget(null);
        setWritePadTarget({
          rowId,
          colId,
          initialValue: val,
          rowIndex: rowIdx,
          colIndex: colIdx,
        });
      },
      [rowIndexById, colIndexById],
    );

    const handleCommitInlineCell = useCallback(
      (rowId: string, colId: string, rawVal: string) => {
        setEditingCell(null);
        commitRowCellUpdate(rowId, colId, rawVal);
      },
      [commitRowCellUpdate],
    );

    const handleCancelInlineEdit = useCallback(() => {
      setEditingCell(null);
    }, []);

    const handleToggleCheckboxCell = useCallback(
      (rowId: string, colId: string) => {
        const currentBot = botRef.current;
        const rowIdx = rowIndexById.get(rowId);
        if (rowIdx === undefined) return;
        const row = currentBot.rows[rowIdx];
        if (!row) return;
        commitRowCellUpdate(rowId, colId, !Boolean(row[colId]));
      },
      [rowIndexById, commitRowCellUpdate],
    );

    const handleToggleRowSelect = useCallback((rowId: string, checked: boolean) => {
      setSelectedRowIds((prev) => {
        const has = prev.has(rowId);
        if (checked && has) return prev;
        if (!checked && !has) return prev;
        const next = new Set(prev);
        if (checked) next.add(rowId);
        else next.delete(rowId);
        return next;
      });
    }, []);

    const applyRowFillColor = useCallback(
      (targetIds: Set<string>, color: string | null) => {
        if (targetIds.size === 0) return;
        const current = botRef.current;
        const nextRows = current.rows.map((r) => {
          if (!targetIds.has(r.id)) return r;
          if (!color) {
            const { _fillColor: _removed, ...rest } = r as BotRow & { _fillColor?: string };
            return rest as BotRow;
          }
          return { ...r, _fillColor: color } as BotRow;
        });
        if (sumCacheRef.current && sumCacheRef.current.rowsRef === current.rows) {
          pendingSumDeltaRef.current = {
            nextRowsRef: nextRows,
            reuseSums: sumCacheRef.current.sums,
          };
        }
        onUpdateBot({
          ...current,
          rows: nextRows,
          updatedAt: new Date().toISOString(),
        });
      },
      [onUpdateBot],
    );

    const handleOpenRowContextMenu = useCallback(
      (
        rowId: string,
        colId: string | null,
        rowIndex: number,
        clientX: number,
        clientY: number,
      ) => {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
        const menuW = Math.min(272, vw - 16);
        const clampedX = Math.max(8, Math.min(clientX, vw - menuW - 8));
        const maxMenuH = Math.min(440, vh - 24);
        const clampedY = Math.max(12, Math.min(clientY, vh - maxMenuH - 12));
        const row = botRef.current.rows[rowIndex];
        if (row && row._fillColor) {
          setCustomRowColor(String(row._fillColor));
        }
        setRowContextMenu({
          rowId,
          colId,
          rowIndex,
          x: clampedX,
          y: clampedY,
        });
      },
      [],
    );

    const handleAddRow = useCallback(() => {
      const currentBot = botRef.current;
      rowSeqRef.current += 1;
      const newRowId = `row_${Date.now()}_${rowSeqRef.current}`;
      const newRow: BotRow = { id: newRowId };
      const nowStamp = new Date().toISOString().slice(0, 16).replace('T', ' ');

      for (let i = 0; i < currentBot.columns.length; i++) {
        const col = currentBot.columns[i];
        if (col.type === 'amount' || col.type === 'number') {
          newRow[col.id] = 0.0;
        } else if (col.type === 'checkbox') {
          newRow[col.id] = false;
        } else if (col.type === 'date') {
          newRow[col.id] = nowStamp;
        } else {
          newRow[col.id] = '';
        }
      }

      const nextRows = currentBot.rows.concat(newRow);
      if (sumCacheRef.current && sumCacheRef.current.rowsRef === currentBot.rows) {
        pendingSumDeltaRef.current = {
          nextRowsRef: nextRows,
          reuseSums: sumCacheRef.current.sums,
        };
      }

      onUpdateBot({
        ...currentBot,
        rows: nextRows,
        updatedAt: new Date().toISOString(),
      });
    }, [onUpdateBot]);

    const handleDuplicateRowById = useCallback(
      (rowId: string) => {
        const currentBot = botRef.current;
        const idx = rowIndexById.get(rowId);
        if (idx === undefined) return;
        const sourceRow = currentBot.rows[idx];
        if (!sourceRow) return;
        rowSeqRef.current += 1;
        const copyRow: BotRow = {
          ...sourceRow,
          id: `row_${Date.now()}_${rowSeqRef.current}`,
        };
        const nextRows = currentBot.rows.slice();
        nextRows.splice(idx + 1, 0, copyRow);
        onUpdateBot({
          ...currentBot,
          rows: nextRows,
          updatedAt: new Date().toISOString(),
        });
      },
      [rowIndexById, onUpdateBot],
    );

    const handleDeleteRowSet = useCallback(
      (targetIds: Set<string>) => {
        if (targetIds.size === 0) return;
        const currentBot = botRef.current;
        const deletedRows: BotRow[] = [];
        const nextRows: BotRow[] = [];

        for (let i = 0; i < currentBot.rows.length; i++) {
          const r = currentBot.rows[i];
          if (targetIds.has(r.id)) deletedRows.push(r);
          else nextRows.push(r);
        }

        if (deletedRows.length === 0) return;

        if (
          !hasFormulasInNumericCols &&
          sumCacheRef.current &&
          sumCacheRef.current.rowsRef === currentBot.rows &&
          deletedRows.length <= currentBot.rows.length / 2
        ) {
          const nextSums = { ...sumCacheRef.current.sums };
          for (let r = 0; r < deletedRows.length; r++) {
            const dr = deletedRows[r];
            for (let c = 0; c < numericColumns.length; c++) {
              const colId = numericColumns[c].id;
              const val = parseNumericValue(dr[colId]);
              if (val !== 0) {
                nextSums[colId] = (nextSums[colId] || 0) - val;
              }
            }
          }
          pendingSumDeltaRef.current = {
            nextRowsRef: nextRows,
            reuseSums: nextSums,
          };
        }

        setSelectedRowIds((prev) => {
          const next = new Set(prev);
          targetIds.forEach((id) => next.delete(id));
          return next;
        });
        onUpdateBot({
          ...currentBot,
          rows: nextRows,
          updatedAt: new Date().toISOString(),
        });
      },
      [hasFormulasInNumericCols, numericColumns, onUpdateBot],
    );

    const handleDeleteSelectedRows = useCallback(() => {
      handleDeleteRowSet(selectedRowIds);
    }, [selectedRowIds, handleDeleteRowSet]);

    const handleSelectAllRows = useCallback(() => {
      setSelectedRowIds((prev) => {
        if (visibleRows.length > 0 && prev.size === visibleRows.length) {
          return new Set();
        }
        return new Set(visibleRows.map((r) => r.id));
      });
    }, [visibleRows]);

    const handleWritePadSave = useCallback(
      (val: string) => {
        if (!writePadTarget) return;
        const { rowId, colId } = writePadTarget;
        setWritePadTarget(null);
        commitRowCellUpdate(rowId, colId, val);
      },
      [writePadTarget, commitRowCellUpdate],
    );

    const handleWritePadStartPickCell = useCallback(
      (currentDraft: string, absLock: boolean) => {
        if (!writePadTarget) return;
        const { rowId, colId, rowIndex, colIndex } = writePadTarget;
        setWritePadTarget(null);
        setFormulaPickTarget({
          rowId,
          colId,
          rowIndex,
          colIndex,
          draft: currentDraft,
          absLock,
          rangeMode: false,
          rangeAnchor: null,
        });
      },
      [writePadTarget],
    );

    const handleWritePadClose = useCallback(() => {
      setWritePadTarget(null);
    }, []);

    const handleDatePickerSave = useCallback(
      (val: string) => {
        if (!datePickerTarget) return;
        const { rowId, colId } = datePickerTarget;
        setDatePickerTarget(null);
        commitRowCellUpdate(rowId, colId, val);
      },
      [datePickerTarget, commitRowCellUpdate],
    );

    const handleDatePickerClose = useCallback(() => {
      setDatePickerTarget(null);
    }, []);

    const writePadMeta = writePadTarget ? colMetaById.get(writePadTarget.colId) : undefined;
    const writePadRow = writePadTarget ? bot.rows[writePadTarget.rowIndex] : undefined;
    const datePickerMeta = datePickerTarget
      ? colMetaById.get(datePickerTarget.colId)
      : undefined;

    const contextTargetIds = useMemo(() => {
      if (!rowContextMenu) return new Set<string>();
      if (selectedRowIds.has(rowContextMenu.rowId) && selectedRowIds.size > 0) {
        return new Set(selectedRowIds);
      }
      return new Set([rowContextMenu.rowId]);
    }, [rowContextMenu, selectedRowIds]);

    const contextRow = rowContextMenu ? bot.rows[rowContextMenu.rowIndex] : undefined;
    const contextCellVal =
      rowContextMenu && rowContextMenu.colId && contextRow
        ? contextRow[rowContextMenu.colId]
        : undefined;
    const contextIsFormula =
      typeof contextCellVal === 'string' && contextCellVal.trim().startsWith('=');
    const contextIsSeries =
      !contextIsFormula &&
      (parseSeriesDate(contextCellVal) !== null || parseSeriesNumber(contextCellVal) !== null);
    const contextCanFill =
      contextCellVal !== undefined &&
      contextCellVal !== null &&
      String(contextCellVal).trim() !== '';
    const contextFillLabel = contextIsFormula
      ? 'Formula'
      : contextIsSeries
      ? 'Series'
      : 'Cell';
    const contextColIdx =
      rowContextMenu && rowContextMenu.colId
        ? colIndexById.get(rowContextMenu.colId) ?? -1
        : -1;

    const pickFormulaPreview = useMemo(() => {
      if (!formulaPickTarget) return null;
      const t = formulaPickTarget.draft.trim();
      if (!t.startsWith('=')) return null;
      const targetRow = bot.rows[formulaPickTarget.rowIndex];
      if (!targetRow) return null;
      return evaluateSimpleFormula(
        t,
        targetRow,
        bot.columns,
        bot.rows,
        formulaPickTarget.rowIndex,
      );
    }, [formulaPickTarget, bot.rows, bot.columns]);

    return (
      <div className="h-[100dvh] flex flex-col bg-[#F4F6F9] select-none pb-14">
        {/* Top App Bar (Deep royal blue #0D47A1) */}
        <header className="shrink-0 z-40 bg-[#0D47A1] text-white shadow-md">
          <div className="max-w-7xl mx-auto px-4 h-14 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button
                onClick={onBack}
                className="p-2 -ml-2 rounded-full hover:bg-white/10 active:bg-white/20 transition"
                aria-label="Back to All Bots"
              >
                <ArrowLeft size={22} className="text-white" />
              </button>

              <div className="flex flex-col">
                <div className="flex items-center gap-2">
                  {isEditingTitle ? (
                    <input
                      type="text"
                      value={titleValue}
                      onChange={(e) => setTitleValue(e.target.value)}
                      onBlur={() => {
                        const trimmed = titleValue.trim();
                        if (trimmed && trimmed !== bot.name) {
                          onUpdateBot({
                            ...bot,
                            name: trimmed,
                            updatedAt: new Date().toISOString(),
                          });
                        } else {
                          setTitleValue(bot.name);
                        }
                        setIsEditingTitle(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const trimmed = titleValue.trim();
                          if (trimmed && trimmed !== bot.name) {
                            onUpdateBot({
                              ...bot,
                              name: trimmed,
                              updatedAt: new Date().toISOString(),
                            });
                          } else {
                            setTitleValue(bot.name);
                          }
                          setIsEditingTitle(false);
                        } else if (e.key === 'Escape') {
                          setTitleValue(bot.name);
                          setIsEditingTitle(false);
                        }
                      }}
                      autoFocus
                      className="bg-white/15 text-white font-bold text-base sm:text-lg px-2 py-0.5 rounded outline-none border border-white/40 max-w-[180px] sm:max-w-xs"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setTitleValue(bot.name);
                        setIsEditingTitle(true);
                      }}
                      className="flex items-center gap-1.5 group text-left hover:bg-white/10 px-1.5 py-0.5 -ml-1.5 rounded transition"
                      title="Click to rename bot"
                    >
                      <span className="font-bold text-base sm:text-lg tracking-tight truncate max-w-[180px] sm:max-w-md">
                        {bot.name}
                      </span>
                      <Edit3
                        size={13}
                        className="text-blue-200 opacity-70 group-hover:opacity-100 shrink-0"
                      />
                    </button>
                  )}
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold tracking-wide uppercase ${
                      bot.botStatus === 'online'
                        ? 'bg-emerald-500 text-white'
                        : bot.botStatus === 'simulator'
                        ? 'bg-blue-400 text-blue-950'
                        : 'bg-gray-400 text-gray-900'
                    }`}
                  >
                    {bot.botStatus}
                  </span>
                </div>
                <span className="text-[11px] text-blue-100/80 -mt-0.5">
                  {bot.rows.length} records • Right-click any row for fill color &amp; actions
                </span>
              </div>
            </div>

            {/* Right Action Icons */}
            <div className="flex items-center gap-1">
              {selectedRowIds.size > 0 ? (
                <button
                  type="button"
                  onClick={handleDeleteSelectedRows}
                  className="px-2.5 py-1 bg-red-600 hover:bg-red-700 text-white rounded-md text-xs font-semibold flex items-center gap-1.5 transition shadow-xs"
                >
                  <Trash2 size={15} />
                  <span>Delete ({selectedRowIds.size})</span>
                </button>
              ) : null}

              {onOpenReports && (
                <button
                  onClick={onOpenReports}
                  className="px-2.5 py-1 rounded-md bg-blue-800/80 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1 transition border border-blue-400/40"
                  title="Daily, Weekly & Monthly Reports"
                >
                  <BarChart3 size={15} className="text-amber-300" />
                  <span className="hidden sm:inline">Reports</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleTriggerExcelImport}
                disabled={isParsingFile || isImportingRows}
                className="p-2 rounded-full hover:bg-white/10 disabled:opacity-50 transition"
                title="Import Excel (.xlsx / .csv / .tsv)"
                aria-label="Import Excel file"
              >
                {isParsingFile ? (
                  <Loader2 size={19} className="animate-spin" />
                ) : (
                  <Upload size={19} />
                )}
              </button>

              <button
                onClick={() => setIsSearchVisible((v) => !v)}
                className="p-2 rounded-full hover:bg-white/10 transition"
                title="Search table"
              >
                <Search size={20} />
              </button>

              <button
                onClick={onAddColumn}
                className="p-2 rounded-full hover:bg-white/10 transition"
                title="Add Column"
              >
                <Plus size={20} />
              </button>

              {onOpenBotSettings && (
                <button
                  onClick={onOpenBotSettings}
                  className="p-2 rounded-full hover:bg-white/10 transition"
                  title="Bot Settings & Rename"
                >
                  <Settings size={19} />
                </button>
              )}
            </div>
          </div>

          {/* Interactive Pick-Cell Formula Bar */}
          {formulaPickTarget && (
            <div className="bg-amber-50 text-slate-900 px-4 py-2 border-t border-amber-300 shadow-inner">
              <div className="max-w-7xl mx-auto flex flex-wrap items-center gap-2">
                <span className="px-2 py-0.5 rounded bg-[#0D47A1] text-white text-[10px] font-bold uppercase tracking-wide flex items-center gap-1">
                  <Crosshair size={11} />
                  <span>
                    Tap cells on table → {colIndexToLetters(formulaPickTarget.colIndex + 1)}
                    {formulaPickTarget.rowIndex + 1}
                  </span>
                </span>
                <input
                  type="text"
                  value={formulaPickTarget.draft}
                  onChange={(e) =>
                    setFormulaPickTarget((prev) =>
                      prev ? { ...prev, draft: e.target.value } : null,
                    )
                  }
                  className="flex-1 min-w-[180px] px-2.5 py-1 text-xs font-mono font-semibold bg-white border border-amber-400 rounded-lg outline-none focus:border-[#0D47A1]"
                  placeholder="=SUM(...)"
                />
                {pickFormulaPreview !== null && (
                  <span className="px-2 py-1 rounded bg-emerald-100 text-emerald-900 text-xs font-mono font-bold">
                    = {String(pickFormulaPreview)}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setFormulaPickTarget((prev) =>
                      prev ? { ...prev, absLock: !prev.absLock } : null,
                    )
                  }
                  className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${
                    formulaPickTarget.absLock
                      ? 'bg-amber-200 border-amber-500 text-amber-950'
                      : 'bg-white border-slate-300 text-slate-700'
                  }`}
                >
                  {formulaPickTarget.absLock ? '$ Locked' : '$ Relative'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setFormulaPickTarget((prev) =>
                      prev
                        ? { ...prev, rangeMode: !prev.rangeMode, rangeAnchor: null }
                        : null,
                    )
                  }
                  className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${
                    formulaPickTarget.rangeMode
                      ? 'bg-indigo-600 border-indigo-700 text-white'
                      : 'bg-white border-slate-300 text-slate-700'
                  }`}
                >
                  {formulaPickTarget.rangeMode
                    ? formulaPickTarget.rangeAnchor
                      ? `End range (${formulaPickTarget.rangeAnchor}:?)`
                      : 'Range: pick start'
                    : 'Single Cell'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const snap = formulaPickTarget;
                    setFormulaPickTarget(null);
                    setWritePadTarget({
                      rowId: snap.rowId,
                      colId: snap.colId,
                      initialValue: snap.draft,
                      rowIndex: snap.rowIndex,
                      colIndex: snap.colIndex,
                    });
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Back to Editor
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const snap = formulaPickTarget;
                    setFormulaPickTarget(null);
                    commitRowCellUpdate(snap.rowId, snap.colId, snap.draft);
                  }}
                  className="px-3 py-1 rounded-lg bg-[#1976D2] hover:bg-[#0D47A1] text-white text-xs font-bold flex items-center gap-1"
                >
                  <Check size={13} />
                  <span>Save</span>
                </button>
                <button
                  type="button"
                  onClick={() => setFormulaPickTarget(null)}
                  className="p-1 text-slate-500 hover:text-slate-800"
                  aria-label="Cancel cell pick"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          )}

          {/* Collapsible Search in table */}
          {isSearchVisible && (
            <div className="bg-[#1565C0] px-4 py-2 border-t border-blue-400/30">
              <div className="max-w-7xl mx-auto flex items-center bg-white rounded-lg px-3 py-1 text-gray-800 shadow-inner">
                <Search size={16} className="text-gray-400 mr-2 shrink-0" />
                <input
                  type="text"
                  placeholder="Filter row values..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                  className="w-full text-xs sm:text-sm bg-transparent outline-none py-1"
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="text-xs text-gray-400 hover:text-gray-600 font-bold px-1"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>
          )}
        </header>

        {/* Hidden File Input for Lossless Excel / CSV / TSV Import */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,.xlsm,.csv,.tsv,.txt,.xls,.xlsb,.ods"
          onChange={handleExcelFileSelected}
          className="hidden"
          aria-hidden="true"
        />

        {/* File Parsing Banner */}
        {isParsingFile && (
          <div className="shrink-0 bg-blue-50 border-b border-blue-200 px-4 py-2 flex items-center gap-2 text-xs font-semibold text-[#0D47A1]">
            <Loader2 size={14} className="animate-spin shrink-0" />
            <span className="truncate">{parseStatusLabel || 'Reading Excel file...'}</span>
          </div>
        )}

        {/* Import Result / Warning Notice */}
        {importNotice && (
          <div
            className={`shrink-0 px-4 py-2 border-b text-xs font-medium flex items-center justify-between gap-2 ${
              importNotice.tone === 'error'
                ? 'bg-red-50 border-red-200 text-red-700'
                : importNotice.tone === 'warning'
                ? 'bg-amber-50 border-amber-300 text-amber-900'
                : 'bg-emerald-50 border-emerald-200 text-emerald-800'
            }`}
          >
            <span className="flex items-center gap-1.5 min-w-0">
              {importNotice.tone === 'warning' && (
                <AlertTriangle size={14} className="text-amber-600 shrink-0" />
              )}
              <span className="truncate">{importNotice.text}</span>
            </span>
            <button
              type="button"
              onClick={() => setImportNotice(null)}
              className="p-0.5 rounded hover:bg-black/5 shrink-0"
              aria-label="Dismiss notice"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Main Table Spreadsheet Container */}
        <div
          ref={tableScrollContainerRef}
          onScroll={handleTableScroll}
          className="flex-1 min-h-0 overflow-auto overscroll-contain [-webkit-overflow-scrolling:touch] pb-6 relative"
        >
          <table className="min-w-full w-max border-separate border-spacing-0 text-xs sm:text-sm bg-white">
            {/* Sticky Column Headers */}
            <thead>
              <tr className="bg-white text-[#111827] select-none font-['Inter',sans-serif]">
                {/* Frozen Left Row Number Header */}
                <th className="sticky left-0 top-0 z-40 h-11 bg-white w-12 min-w-[48px] max-w-[48px] border-t border-r border-b border-[#E5E7EB] text-center align-middle font-semibold text-[#64748B] px-1.5 shadow-[1px_1px_3px_rgba(15,23,42,0.04)]">
                  <div className="flex items-center justify-center gap-1">
                    <input
                      type="checkbox"
                      checked={
                        visibleRows.length > 0 && selectedRowIds.size === visibleRows.length
                      }
                      onChange={handleSelectAllRows}
                      className="h-[15px] w-[15px] rounded-[4px] border border-[#CBD5E1] accent-[#111827] focus:ring-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#64748B]/25 cursor-pointer"
                      title="Select all"
                    />
                    <span className="text-[10px] font-semibold text-[#64748B] leading-none" aria-hidden="true">
                      #
                    </span>
                  </div>
                </th>

                {/* Data Column Headers (Tap to open Edit Column Properties) */}
                {columnMetas.map((meta, colIdx) => {
                  const letter = colIndexToLetters(colIdx + 1);
                  return (
                    <th
                      key={meta.col.id}
                      onClick={() => onOpenColumnProperties(meta.col)}
                      style={meta.widthStyle}
                      className="sticky top-0 z-20 h-11 bg-white border-t border-r border-b border-[#E5E7EB] px-3 py-1.5 text-left align-middle font-semibold text-[12.5px] tracking-[-0.006em] text-[#111827] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-colors cursor-pointer group"
                      title="Tap to Edit Column Properties"
                    >
                      <div className="flex items-center justify-between gap-2 min-w-0 min-h-[30px] px-1.5 -mx-1.5 rounded-[8px] group-hover:bg-[#F8FAFC] transition-colors">
                        <span className="truncate text-[#111827]">
                          <span className="text-[10px] font-medium text-[#64748B] mr-1.5">
                            {letter}
                          </span>
                          {meta.col.name}
                        </span>
                        <span className="text-[10px] font-medium uppercase tracking-wide bg-white border border-[#E5E7EB] text-[#64748B] px-1.5 py-0.5 rounded-[6px] shrink-0">
                          {meta.col.type}
                        </span>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>

            {/* Memoized Table Body — windowed for large tables (>200 rows) so mobile scrolling stays smooth */}
            <tbody>
              {(() => {
                const VIRTUAL_THRESHOLD = 200;
                const EST_ROW_H = 40;
                const OVERSCAN = 60;
                const useWindow = visibleRows.length > VIRTUAL_THRESHOLD;
                const startIdx = useWindow
                  ? Math.max(0, Math.floor(virtualViewport.scrollTop / EST_ROW_H) - OVERSCAN)
                  : 0;
                const endIdx = useWindow
                  ? Math.min(
                      visibleRows.length,
                      Math.ceil((virtualViewport.scrollTop + virtualViewport.viewportH) / EST_ROW_H) +
                        OVERSCAN,
                    )
                  : visibleRows.length;
                const topPad = useWindow ? startIdx * EST_ROW_H : 0;
                const bottomPad = useWindow ? (visibleRows.length - endIdx) * EST_ROW_H : 0;
                const renderedRows = useWindow ? visibleRows.slice(startIdx, endIdx) : visibleRows;
                const colSpan = columnMetas.length + 1;

                return (
                  <>
                    {topPad > 0 && (
                      <tr aria-hidden="true" style={{ height: `${topPad}px` }}>
                        <td colSpan={colSpan} className="p-0 border-0" />
                      </tr>
                    )}
                    {renderedRows.map((row, sliceIdx) => {
                      const visibleIdx = startIdx + sliceIdx;
                      const canonicalRowIdx = rowIndexById.get(row.id) ?? visibleIdx;
                      let fillColRange: string | null = null;
                      if (fillDragState) {
                        const minR = Math.min(fillDragState.sourceRowIdx, fillDragState.targetRowIdx);
                        const maxR = Math.max(fillDragState.sourceRowIdx, fillDragState.targetRowIdx);
                        if (canonicalRowIdx >= minR && canonicalRowIdx <= maxR) {
                          const minC = Math.min(fillDragState.sourceColIdx, fillDragState.targetColIdx);
                          const maxC = Math.max(fillDragState.sourceColIdx, fillDragState.targetColIdx);
                          fillColRange = `${minC}:${maxC}`;
                        }
                      }
                      return (
                        <MemoTableRow
                          key={row.id}
                          row={row}
                          rowIndex={canonicalRowIdx}
                          allRows={bot.rows}
                          columns={bot.columns}
                          columnMetas={columnMetas}
                          isSelected={selectedRowIds.has(row.id)}
                          editingColId={
                            editingCell && editingCell.rowId === row.id ? editingCell.colId : null
                          }
                          activeColId={
                            activeCell && activeCell.rowId === row.id ? activeCell.colId : null
                          }
                          fillColRange={fillColRange}
                          isFormulaPicking={Boolean(formulaPickTarget)}
                          onToggleRowSelect={handleToggleRowSelect}
                          onActivateCell={handleActivateCell}
                          onOpenWritePadCell={handleOpenWritePadCell}
                          onCommitInlineCell={handleCommitInlineCell}
                          onCancelInlineEdit={handleCancelInlineEdit}
                          onToggleCheckboxCell={handleToggleCheckboxCell}
                          onFillFormula={handleFillFormula}
                          onOpenRowContextMenu={handleOpenRowContextMenu}
                          onStartFillDrag={handleStartFillDrag}
                        />
                      );
                    })}
                    {bottomPad > 0 && (
                      <tr aria-hidden="true" style={{ height: `${bottomPad}px` }}>
                        <td colSpan={colSpan} className="p-0 border-0" />
                      </tr>
                    )}
                  </>
                );
              })()}
            </tbody>
          </table>

          {/* Add Row Button: Blue square '+' button below last row */}
          <div className="p-3 bg-white border-b border-gray-200 flex items-center justify-between">
            <button
              onClick={handleAddRow}
              className="w-9 h-9 rounded-md bg-[#1976D2] hover:bg-[#1565C0] text-white flex items-center justify-center shadow-xs transition active:scale-95"
              title="Append Row"
              aria-label="Add new record"
            >
              <Plus size={20} />
            </button>

            <span className="text-xs text-gray-500 font-medium">
              {visibleRows.length} rows displayed
            </span>
          </div>
        </div>

        {/* Sticky Summary Footer (Σ): Automatically calculates and displays live sum of numeric columns */}
        <footer className="shrink-0 z-30 bg-[#0D47A1] text-white shadow-lg border-t border-blue-900">
          <div className="px-4 py-2.5 flex items-center justify-between text-xs sm:text-sm font-semibold overflow-x-auto">
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-base font-bold text-amber-300">Σ Live Totals:</span>
            </div>

            <div className="flex items-center gap-4 divide-x divide-blue-400/40 pl-3">
              {numericColumns.map((col) => {
                const total = columnSums[col.id] || 0;
                const symbol = col.currency && col.currency !== 'None' ? col.currency : '$';
                return (
                  <div key={col.id} className="pl-3 flex items-center gap-1.5 shrink-0">
                    <span className="text-blue-200 text-xs font-normal truncate max-w-[120px]">
                      {col.name}:
                    </span>
                    <span className="text-amber-300 font-mono font-bold text-sm tracking-wide">
                      {symbol}
                      {total.toLocaleString('en-US', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </footer>

        {/* Bottom Action Toolbar (5 evenly spaced icons) */}
        <div className="fixed bottom-0 left-0 right-0 h-14 bg-white border-t border-gray-200 flex items-center justify-around z-40 px-2 shadow-md">
          {/* 1. Column/Command Settings */}
          <button
            onClick={onAddColumn}
            className="flex flex-col items-center justify-center text-gray-600 hover:text-[#1976D2] transition py-1 px-3"
            title="Column & Command Settings"
          >
            <SlidersHorizontal size={20} />
            <span className="text-[10px] font-medium mt-0.5">Columns</span>
          </button>

          {/* 2. Filter Rows */}
          <button
            onClick={onOpenFilterModal}
            className="flex flex-col items-center justify-center text-gray-600 hover:text-[#1976D2] transition py-1 px-3"
            title="Filter Rows"
          >
            <Filter size={20} />
            <span className="text-[10px] font-medium mt-0.5">Filter</span>
          </button>

          {/* 3. Live Bot Tester / Broadcast Message */}
          <button
            onClick={onOpenLiveTester}
            className="flex flex-col items-center justify-center text-[#1976D2] hover:text-[#0D47A1] transition py-1 px-3 relative"
            title="Live Bot Tester & Broadcast"
          >
            <div className="w-8 h-8 rounded-full bg-blue-100 flex items-center justify-center text-[#1976D2]">
              <Send size={16} />
            </div>
            <span className="text-[10px] font-bold mt-0.5">Tester</span>
          </button>

          {/* 4. Share / Export Table */}
          <button
            onClick={onExportCsv}
            className="flex flex-col items-center justify-center text-gray-600 hover:text-[#1976D2] transition py-1 px-3"
            title="Share / Export CSV"
          >
            <Share2 size={20} />
            <span className="text-[10px] font-medium mt-0.5">Export</span>
          </button>

          {/* 5. More Options (Pivot Summary Graph, Clear Data) */}
          <div className="relative">
            <button
              onClick={() => {
                setConfirmClearAll(false);
                setShowMoreMenu((prev) => !prev);
              }}
              className="flex flex-col items-center justify-center text-gray-600 hover:text-[#1976D2] transition py-1 px-3"
              title="More Options"
            >
              <MoreHorizontal size={20} />
              <span className="text-[10px] font-medium mt-0.5">More</span>
            </button>

            {showMoreMenu && (
              <div
                className="absolute right-0 bottom-14 w-52 bg-white rounded-xl shadow-2xl border border-gray-200 py-1.5 z-50 animate-in fade-in zoom-in-95"
                onClick={(e) => e.stopPropagation()}
              >
                {onOpenBotSettings && (
                  <button
                    onClick={() => {
                      setShowMoreMenu(false);
                      onOpenBotSettings();
                    }}
                    className="w-full px-3 py-2 text-xs font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0D47A1] flex items-center gap-2 text-left"
                  >
                    <Settings size={16} className="text-[#0D47A1]" />
                    <span>Bot Settings / Rename</span>
                  </button>
                )}

                {onOpenReports && (
                  <button
                    onClick={() => {
                      setShowMoreMenu(false);
                      onOpenReports();
                    }}
                    className="w-full px-3 py-2 text-xs font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0D47A1] flex items-center gap-2 text-left"
                  >
                    <BarChart3 size={16} className="text-[#0D47A1]" />
                    <span>Daily/Weekly/Monthly Reports</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleTriggerExcelImport}
                  className="w-full px-3 py-2 text-xs font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0D47A1] flex items-center gap-2 text-left"
                >
                  <FileSpreadsheet size={16} className="text-emerald-600" />
                  <span>Import Excel / CSV</span>
                </button>

                <button
                  onClick={() => {
                    setShowMoreMenu(false);
                    onOpenPivotGraph();
                  }}
                  className="w-full px-3 py-2 text-xs font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0D47A1] flex items-center gap-2 text-left"
                >
                  <PieChart size={16} className="text-[#1976D2]" />
                  <span>Pivot Summary Graph</span>
                </button>

                {confirmClearAll ? (
                  <button
                    onClick={() => {
                      setConfirmClearAll(false);
                      setShowMoreMenu(false);
                      setSelectedRowIds(new Set());
                      onUpdateBot({
                        ...bot,
                        rows: [],
                        updatedAt: new Date().toISOString(),
                      });
                    }}
                    className="w-full px-3 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 flex items-center gap-2 text-left"
                  >
                    <Trash2 size={16} />
                    <span>Confirm Clear All Rows</span>
                  </button>
                ) : (
                  <button
                    onClick={() => setConfirmClearAll(true)}
                    className="w-full px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 flex items-center gap-2 text-left"
                  >
                    <Trash2 size={16} />
                    <span>Clear All Rows</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Row Fill Color & Action Context Menu */}
        {rowContextMenu && (
          <div
            ref={contextMenuRef}
            style={{ left: rowContextMenu.x, top: rowContextMenu.y }}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            className="fixed z-50 w-[272px] max-w-[calc(100vw-16px)] max-h-[82vh] overflow-y-auto bg-white rounded-xl shadow-2xl border border-slate-200 text-xs text-slate-800"
          >
            <div className="bg-slate-50 px-3 py-2 border-b border-slate-200 flex items-center justify-between sticky top-0 z-10">
              <span className="font-bold text-slate-700">
                {contextTargetIds.size > 1
                  ? `${contextTargetIds.size} Selected Rows`
                  : `Row #${rowContextMenu.rowIndex + 1}`}
              </span>
              <button
                type="button"
                onClick={() => setRowContextMenu(null)}
                className="p-0.5 text-slate-400 hover:text-slate-700"
                aria-label="Close menu"
              >
                <X size={14} />
              </button>
            </div>

            {/* 1. Select Cell & Show Toolbar */}
            <div className="py-1 border-b border-slate-100">
              <button
                type="button"
                onClick={() => {
                  handleToggleRowSelect(rowContextMenu.rowId, true);
                  if (rowContextMenu.colId) {
                    setActiveCell({
                      rowId: rowContextMenu.rowId,
                      colId: rowContextMenu.colId,
                    });
                  }
                  setRowContextMenu(null);
                }}
                className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-slate-700"
              >
                <CheckSquare size={14} className="text-[#1976D2]" />
                <span>Select Cell &amp; Show Toolbar</span>
              </button>
            </div>

            {/* 2. Row Fill Color (Right below "Select Cell & Show Toolbar") */}
            <div className="p-2.5 bg-slate-50/80 border-b border-slate-200 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wide text-slate-600 flex items-center gap-1">
                  <PaintBucket size={12} className="text-[#1976D2]" />
                  <span>Row Fill Color</span>
                </span>
                {contextRow?._fillColor && (
                  <span className="text-[10px] font-mono text-slate-500">
                    {String(contextRow._fillColor)}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-6 gap-1.5">
                {ROW_FILL_PRESETS.map((swatch) => {
                  const isCurrent =
                    contextRow?._fillColor &&
                    String(contextRow._fillColor).toLowerCase() ===
                      swatch.hex.toLowerCase();
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      onClick={() => {
                        applyRowFillColor(contextTargetIds, swatch.hex);
                        setRowContextMenu(null);
                      }}
                      style={{ backgroundColor: swatch.hex }}
                      className={`h-7 w-full rounded-md border transition active:scale-95 ${
                        isCurrent
                          ? 'border-[#0D47A1] ring-2 ring-[#1976D2]'
                          : 'border-slate-300'
                      }`}
                      title={swatch.label}
                      aria-label={`Set row fill color ${swatch.label}`}
                    />
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5 pt-0.5">
                <label className="flex-1 flex items-center gap-1.5 px-2 py-1 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 cursor-pointer">
                  <input
                    type="color"
                    value={customRowColor}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomRowColor(val);
                      applyRowFillColor(contextTargetIds, val);
                    }}
                    className="w-5 h-5 rounded cursor-pointer border-0 bg-transparent p-0 shrink-0"
                    aria-label="Custom row fill color"
                  />
                  <span className="text-[11px] font-semibold text-slate-700 truncate">
                    Custom ({customRowColor.toUpperCase()})
                  </span>
                </label>
                <button
                  type="button"
                  onClick={() => {
                    applyRowFillColor(contextTargetIds, null);
                    setRowContextMenu(null);
                  }}
                  className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1 shrink-0"
                  title="Clear Color"
                >
                  <RotateCcw size={12} />
                  <span>Clear Color</span>
                </button>
              </div>
            </div>

            {/* 3. Cell & Row Editing Actions */}
            <div className="py-1 border-b border-slate-100">
              {rowContextMenu.colId && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const colId = rowContextMenu.colId!;
                      const raw =
                        contextCellVal !== undefined && contextCellVal !== null
                          ? String(contextCellVal)
                          : '';
                      setCopiedCell({
                        value: raw,
                        sourceRowIdx: rowContextMenu.rowIndex,
                        sourceColIdx: Math.max(0, contextColIdx),
                      });
                      try {
                        navigator.clipboard?.writeText(raw);
                      } catch {
                        /* ignore clipboard permission errors */
                      }
                      commitRowCellUpdate(rowContextMenu.rowId, colId, '');
                      setRowContextMenu(null);
                    }}
                    className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-slate-700"
                  >
                    <Scissors size={14} className="text-slate-500" />
                    <span>Cut</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const raw =
                        contextCellVal !== undefined && contextCellVal !== null
                          ? String(contextCellVal)
                          : '';
                      setCopiedCell({
                        value: raw,
                        sourceRowIdx: rowContextMenu.rowIndex,
                        sourceColIdx: Math.max(0, contextColIdx),
                      });
                      try {
                        navigator.clipboard?.writeText(raw);
                      } catch {
                        /* ignore clipboard permission errors */
                      }
                      setRowContextMenu(null);
                    }}
                    className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-slate-700"
                  >
                    <Copy size={14} className="text-slate-500" />
                    <span>Copy</span>
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      const { rowId, colId, rowIndex } = rowContextMenu;
                      setRowContextMenu(null);
                      if (!colId) return;
                      let pasteVal = '';
                      if (copiedCell) {
                        pasteVal = copiedCell.value;
                        if (pasteVal.trim().startsWith('=')) {
                          const targetColIndex = Math.max(0, contextColIdx);
                          pasteVal = shiftFormulaReferences(
                            pasteVal,
                            rowIndex - copiedCell.sourceRowIdx,
                            targetColIndex - copiedCell.sourceColIdx,
                          );
                        }
                      } else {
                        try {
                          pasteVal = (await navigator.clipboard?.readText()) || '';
                        } catch {
                          pasteVal = '';
                        }
                      }
                      if (pasteVal !== '' || copiedCell) {
                        commitRowCellUpdate(rowId, colId, pasteVal);
                      }
                    }}
                    className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-slate-700"
                  >
                    <ClipboardPaste size={14} className="text-slate-500" />
                    <span>Paste</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const { rowId, colId } = rowContextMenu;
                      setRowContextMenu(null);
                      if (colId) handleOpenWritePadCell(rowId, colId);
                    }}
                    className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-[#0D47A1]"
                  >
                    <FileEdit size={14} className="text-[#0D47A1]" />
                    <span>Fill</span>
                  </button>
                </>
              )}

              {contextCanFill && rowContextMenu.colId && (
                <>
                  {rowContextMenu.rowIndex + 1 < bot.rows.length && (
                    <button
                      type="button"
                      onClick={() => {
                        const nextRow = bot.rows[rowContextMenu.rowIndex + 1];
                        if (nextRow && rowContextMenu.colId) {
                          handleFillFormula(
                            rowContextMenu.rowId,
                            rowContextMenu.colId,
                            nextRow.id,
                            rowContextMenu.colId,
                          );
                        }
                        setRowContextMenu(null);
                      }}
                      className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-[#0D47A1]"
                    >
                      <ArrowDown size={14} />
                      <span>Fill {contextFillLabel} Down 1 Row</span>
                    </button>
                  )}

                  {rowContextMenu.rowIndex + 1 < bot.rows.length && (
                    <button
                      type="button"
                      onClick={() => {
                        const lastRow = bot.rows[bot.rows.length - 1];
                        if (lastRow && rowContextMenu.colId) {
                          handleFillFormula(
                            rowContextMenu.rowId,
                            rowContextMenu.colId,
                            lastRow.id,
                            rowContextMenu.colId,
                          );
                        }
                        setRowContextMenu(null);
                      }}
                      className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-[#0D47A1]"
                    >
                      <ArrowDown size={14} />
                      <span>Fill {contextFillLabel} Down to Bottom</span>
                    </button>
                  )}

                  {contextColIdx >= 0 && contextColIdx + 1 < bot.columns.length && (
                    <button
                      type="button"
                      onClick={() => {
                        const nextCol = bot.columns[contextColIdx + 1];
                        if (nextCol) {
                          handleFillFormula(
                            rowContextMenu.rowId,
                            rowContextMenu.colId!,
                            rowContextMenu.rowId,
                            nextCol.id,
                          );
                        }
                        setRowContextMenu(null);
                      }}
                      className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-[#0D47A1]"
                    >
                      <ArrowRight size={14} />
                      <span>Fill {contextFillLabel} Right 1 Col</span>
                    </button>
                  )}
                </>
              )}
            </div>

            {/* Duplicate / Delete Row */}
            <div className="py-1">
              <button
                type="button"
                onClick={() => {
                  handleDuplicateRowById(rowContextMenu.rowId);
                  setRowContextMenu(null);
                }}
                className="w-full px-3 py-1.5 hover:bg-blue-50 flex items-center gap-2 text-left font-medium text-slate-700"
              >
                <Copy size={14} className="text-slate-500" />
                <span>Duplicate Row</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  handleDeleteRowSet(contextTargetIds);
                  setRowContextMenu(null);
                }}
                className="w-full px-3 py-1.5 hover:bg-red-50 flex items-center gap-2 text-left font-medium text-red-600"
              >
                <Trash2 size={14} />
                <span>
                  {contextTargetIds.size > 1
                    ? `Delete ${contextTargetIds.size} Rows`
                    : `Delete Row #${rowContextMenu.rowIndex + 1}`}
                </span>
              </button>
            </div>
          </div>
        )}

        {/* Write Pad Overlay (isolated state so typing/closing never re-renders table) */}
        {writePadTarget && writePadMeta && writePadRow && (
          <WritePadOverlay
            colName={writePadMeta.col.name}
            rowIndex={writePadTarget.rowIndex}
            colIndex={writePadTarget.colIndex}
            initialValue={writePadTarget.initialValue}
            isNumeric={writePadMeta.isNumeric}
            columns={bot.columns}
            allRows={bot.rows}
            currentRow={writePadRow}
            onSave={handleWritePadSave}
            onStartPickCell={handleWritePadStartPickCell}
            onClose={handleWritePadClose}
          />
        )}

        {/* Calendar Date Picker Overlay (isolated state so browsing/saving/closing is instant) */}
        {datePickerTarget && datePickerMeta && (
          <DateCalendarOverlay
            colName={datePickerMeta.col.name}
            rowIndex={datePickerTarget.rowIndex}
            initialValue={datePickerTarget.initialValue}
            onSave={handleDatePickerSave}
            onClose={handleDatePickerClose}
          />
        )}

        {/* Lossless Excel / File Import Modal */}
        {parsedWorkbook && (
          <ExcelImportModal
            workbook={parsedWorkbook}
            existingColCount={bot.columns.length}
            existingRowCount={bot.rows.length}
            isImporting={isImportingRows}
            progress={importProgress}
            errorMsg={importError}
            onConfirm={handleConfirmExcelImport}
            onClose={() => {
              if (!isImportingRows) {
                setParsedWorkbook(null);
                setImportError(null);
              }
            }}
          />
        )}
      </div>
    );
  },
);
