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
  let s = raw.replace(/\u00A0/g, ' ').trim();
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
  const colMap = new Map<string, ColumnDef>();
  const colByLowerName = new Map<string, ColumnDef>();
  for (let i = 0; i < columns.length; i++) {
    colMap.set(colIndexToLetters(i + 1), columns[i]);
    const lowerName = (columns[i].name || '').trim().toLowerCase();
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
    const m = cStr.match(/^(>=|<=|<>|>|<|=)(.*)$/);
    if (!m) {
      if (cStr.includes('*') || cStr.includes('?')) {
        const escaped = cStr
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.');
        return new RegExp(`^${escaped}$`, 'i').test(String(v ?? '').trim());
      }
      if (vBlank) return false;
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
    if (op === '<>' && rhs === '') return !vBlank;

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
      /\s*(\$?[A-Z]+\$?\d+|\{[^}]+\}|(?:\d+(?:\.\d+)?|\.\d+)|"(?:[^"]|"")*"|<=|>=|<>|\$?[A-Za-z_][A-Za-z0-9_.]*|[()+\-*/^%,:<>=])\s*/gi,
    ) || [];
  let pos = 0;
  const peek = () => tokens[pos]?.trim() || '';
  const pop = () => tokens[pos++]?.trim() || '';

  const primary = (): unknown => {
    const t = pop();
    if (!t) return 0;
    if (t === '(') {
      const v = compare();
      if (peek() === ')') pop();
      return v;
    }
    if (t.startsWith('"')) return t.slice(1, -1).replace(/""/g, '"');
    if (/^(?:\d|\.\d)/.test(t)) return Number(t);
    if (t.startsWith('{')) {
      const targetName = t.slice(1, -1).trim().toLowerCase();
      const c = colByLowerName.get(targetName);
      return c ? resolveCellAt(rowIndex, c) : 0;
    }
    if (/^\$?[A-Z]+\$?\d+$/i.test(t)) return cell(t);
    if (/^\$?[A-Za-z_]/.test(t)) {
      const cleanIdent = t.replace(/^\$/, '');
      const name = cleanIdent.toUpperCase();
      if (name === 'TRUE') return true;
      if (name === 'FALSE') return false;
      if (peek() !== '(') {
        const namedCol = colByLowerName.get(cleanIdent.toLowerCase());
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

function shiftFormulaReferences(formula: string, rowDelta: number, colDelta: number): string {
  // Split out string literals "..." and {Column Name} tokens so text inside quotes/braces never shifts.
  const segments = formula.match(/"(?:[^"]|"")*"|\{[^}]+\}|[^"{]+/g) || [formula];
  return segments
    .map((seg) => {
      if (seg.startsWith('"') || seg.startsWith('{')) return seg;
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
              draggable={isFormulaCell && !isEditing}
              onDragStart={(e) => {
                if (!isFormulaCell || isEditing) {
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
                    }`}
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

              {/* Drag Fill Handle for Formula Cells */}
              {isFormulaCell && !isEditing && !isFormulaPicking && (
                <button
                  type="button"
                  draggable={false}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onStartFillDrag(row.id, col.id, rowIndex, colIdx);
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className={`touch-none absolute bottom-0 right-0 w-3 h-3 bg-[#1976D2] border border-white rounded-tl-[3px] cursor-crosshair transition-opacity ${
                    isActive ? 'opacity-100' : 'opacity-45 group-hover:opacity-100'
                  }`}
                  title="Drag down or right to fill formula (auto-shifts relative refs)"
                  aria-label="Drag to fill formula"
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

    const rowSeqRef = useRef(0);
    const botRef = useRef(bot);
    botRef.current = bot;
    const fillDragRef = useRef(fillDragState);
    fillDragRef.current = fillDragState;
    const contextMenuRef = useRef<HTMLDivElement | null>(null);
    const tableScrollContainerRef = useRef<HTMLDivElement | null>(null);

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
    }, [bot.id]);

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
        const formula = current.rows[sourceRowIndex]?.[sourceColId];
        if (typeof formula !== 'string' || !formula.trim().startsWith('=')) return;
        if (sourceRowIndex === targetRowIndex && sourceColIndex === targetColIndex) return;

        const minR = Math.min(sourceRowIndex, targetRowIndex);
        const maxR = Math.max(sourceRowIndex, targetRowIndex);
        const minC = Math.min(sourceColIndex, targetColIndex);
        const maxC = Math.max(sourceColIndex, targetColIndex);

        const nextRows = current.rows.slice();
        for (let r = minR; r <= maxR; r++) {
          const baseRow = nextRows[r];
          if (!baseRow) continue;
          let updatedRow: BotRow | null = null;
          for (let c = minC; c <= maxC; c++) {
            if (r === sourceRowIndex && c === sourceColIndex) continue;
            const col = current.columns[c];
            if (!col) continue;
            const shifted = shiftFormulaReferences(
              formula,
              r - sourceRowIndex,
              c - sourceColIndex,
            );
            updatedRow = { ...(updatedRow || baseRow), [col.id]: shifted };
          }
          if (updatedRow) {
            nextRows[r] = updatedRow;
          }
        }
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

      const onPointerUp = () => {
        const finalState = fillDragRef.current;
        setFillDragState(null);
        if (!finalState) return;
        const targetRow = botRef.current.rows[finalState.targetRowIdx];
        const targetCol = botRef.current.columns[finalState.targetColIdx];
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

        {/* Main Table Spreadsheet Container */}
        <div
          ref={tableScrollContainerRef}
          className="flex-1 min-h-0 overflow-auto overscroll-contain [-webkit-overflow-scrolling:touch] pb-6 relative"
        >
          <table className="min-w-full w-max border-separate border-spacing-0 text-xs sm:text-sm bg-white">
            {/* Sticky Column Headers */}
            <thead>
              <tr className="bg-[#F8FAFC] text-gray-700 select-none">
                {/* Frozen Left Row Number Header */}
                <th className="sticky left-0 top-0 z-40 bg-[#F1F5F9] w-12 min-w-[48px] max-w-[48px] border-r border-b border-gray-300 text-center font-bold text-gray-500 py-3">
                  <input
                    type="checkbox"
                    checked={
                      visibleRows.length > 0 && selectedRowIds.size === visibleRows.length
                    }
                    onChange={handleSelectAllRows}
                    className="rounded text-[#1976D2] focus:ring-0 cursor-pointer"
                    title="Select all"
                  />
                </th>

                {/* Data Column Headers (Tap to open Edit Column Properties) */}
                {columnMetas.map((meta, colIdx) => {
                  const letter = colIndexToLetters(colIdx + 1);
                  return (
                    <th
                      key={meta.col.id}
                      onClick={() => onOpenColumnProperties(meta.col)}
                      style={meta.widthStyle}
                      className="sticky top-0 z-20 bg-[#F8FAFC] border-r border-b border-gray-300 px-3 py-3 text-left font-bold text-gray-800 hover:bg-blue-50 transition cursor-pointer group"
                      title="Tap to Edit Column Properties"
                    >
                      <div className="flex items-center justify-between gap-1 min-w-0">
                        <span className="truncate group-hover:text-[#0D47A1]">
                          <span className="text-[10px] font-mono text-gray-400 mr-1">
                            {letter}
                          </span>
                          {meta.col.name}
                        </span>
                        <span className="text-[10px] font-mono uppercase bg-gray-200/80 group-hover:bg-blue-200 text-gray-600 px-1 py-0.5 rounded shrink-0">
                          {meta.col.type}
                        </span>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>

            {/* Memoized Table Body — only affected rows re-render */}
            <tbody>
              {visibleRows.map((row, visibleIdx) => {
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

              {contextIsFormula && rowContextMenu.colId && (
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
                      <span>Fill Formula Down 1 Row</span>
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
                      <span>Fill Formula Down to Bottom</span>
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
                      <span>Fill Formula Right 1 Col</span>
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
      </div>
    );
  },
);
