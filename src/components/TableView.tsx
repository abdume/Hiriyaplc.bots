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

function parseNumericValue(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (raw === undefined || raw === null || raw === '') return 0;
  const parsed = parseFloat(String(raw).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}


function evaluateSimpleFormula(
  rawExpr: string, row: BotRow, columns: ColumnDef[],
  rows: BotRow[] = [row], rowIndex = Math.max(0, rows.indexOf(row)), depth = 0,
): string | number {
  void rowIndex;
  if (depth > 20) return rawExpr;
  const source = rawExpr.trim();
  if (!source.startsWith('=')) return rawExpr;
  const colLetters = (n: number) => {
    let out = '';
    while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
    return out;
  };
  const colNumber = (s: string) => s.toUpperCase().split('').reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const colMap = new Map(columns.map((c, i) => [colLetters(i + 1), c]));
  const num = (v: unknown): number => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return parseNumericValue(v);
  };
  const cell = (ref: string): unknown => {
    const m = ref.match(/^\$?([A-Z]+)\$?(\d+)$/i);
    if (!m) return 0;
    const target = rows[Number(m[2]) - 1];
    const col = colMap.get(m[1].toUpperCase());
    if (!target || !col) return 0;
    const value = target[col.id];
    return typeof value === 'string' && value.trim().startsWith('=')
      ? evaluateSimpleFormula(value, target, columns, rows, Number(m[2]) - 1, depth + 1) : value ?? 0;
  };
  const flatten = (v: any): any[] => Array.isArray(v) ? v.flatMap(flatten) : [v];
  const criteria = (v: any, c: any): boolean => {
    const m = String(c ?? '').match(/^(>=|<=|<>|>|<|=)(.*)$/);
    if (!m) return String(v).toLowerCase() === String(c ?? '').toLowerCase();
    const rhs = m[2].replace(/^"|"$/g, '');
    const a = num(v), b = Number(rhs);
    return m[1] === '>' ? a > b : m[1] === '<' ? a < b : m[1] === '>=' ? a >= b :
      m[1] === '<=' ? a <= b : m[1] === '<>' ? String(v) !== rhs : String(v) === rhs || a === b;
  };

  const tokens = source.slice(1).match(/\s*(\$?[A-Z]+\$?\d+|\{[^}]+\}|\d+(?:\.\d+)?|"(?:[^"]|"")*"|<=|>=|<>|[A-Za-z_][A-Za-z0-9_.]*|[()+\-*/^,:<>=])\s*/gi) || [];
  let pos = 0;
  const peek = () => tokens[pos]?.trim() || '';
  const pop = () => tokens[pos++]?.trim() || '';
  type V = any;
  const primary = (): V => {
    const t = pop();
    if (!t) return 0;
    if (t === '(') { const v = compare(); if (peek() === ')') pop(); return v; }
    if (t.startsWith('"')) return t.slice(1, -1).replace(/""/g, '"');
    if (/^\d/.test(t)) return Number(t);
    if (t.startsWith('{')) {
      const c = columns.find(x => x.name.toLowerCase() === t.slice(1, -1).trim().toLowerCase());
      return c ? row[c.id] ?? 0 : 0;
    }
    if (/^\$?[A-Z]+\$?\d+$/i.test(t)) return cell(t);
    if (/^[A-Za-z_]/.test(t)) {
      const name = t.toUpperCase();
      if (name === 'TRUE') return true;
      if (name === 'FALSE') return false;
      if (peek() !== '(') {
        const c = columns.find(x => x.name.toLowerCase() === t.toLowerCase());
        return c ? row[c.id] ?? 0 : 0;
      }
      pop();
      const args: V[] = [];
      while (peek() && peek() !== ')') { args.push(compare()); if (peek() === ',') pop(); else break; }
      if (peek() === ')') pop();
      const vals = flatten(args[0] ?? 0);
      if (name === 'IF') return args[0] ? args[1] ?? false : args[2] ?? false;
      if (name === 'SUM') return vals.reduce((a, v) => a + num(v), 0);
      if (name === 'AVERAGE') return vals.length ? vals.reduce((a, v) => a + num(v), 0) / vals.length : 0;
      if (name === 'COUNTIF') return vals.filter(v => criteria(v, args[1])).length;
      if (name === 'SUMIF') {
        const tests = flatten(args[0] ?? 0), sums = flatten(args[2] ?? args[0] ?? 0);
        return tests.reduce((a, v, i) => a + (criteria(v, args[1]) ? num(sums[i]) : 0), 0);
      }
      if (name === 'SUMIFS') {
        const sums = flatten(args[0] ?? 0);
        return sums.reduce((total, v, i) => {
          for (let j = 1; j + 1 < args.length; j += 2) if (!criteria(flatten(args[j])[i], args[j + 1])) return total;
          return total + num(v);
        }, 0);
      }
      if (name === 'FILTER') {
        const data = flatten(args[0] ?? 0), include = flatten(args[1] ?? 0);
        const result = data.filter((_, i) => Boolean(include[i]));
        return result.length ? result.join(', ') : args[2] ?? '';
      }
      return 0;
    }
    return 0;
  };
  const range = (): V => {
    const startPos = pos, first = primary();
    if (peek() !== ':') return first;
    pop(); const end = pop();
    const a = tokens[startPos]?.trim().match(/^\$?([A-Z]+)\$?(\d+)$/i);
    const b = end.match(/^\$?([A-Z]+)\$?(\d+)$/i);
    if (!a || !b) return first;
    const out: V[] = [];
    for (let r = Math.min(+a[2], +b[2]); r <= Math.max(+a[2], +b[2]); r++)
      for (let c = Math.min(colNumber(a[1]), colNumber(b[1])); c <= Math.max(colNumber(a[1]), colNumber(b[1])); c++)
        out.push(cell(`${colLetters(c)}${r}`));
    return out;
  };
  const power = (): V => { let v = range(); while (peek() === '^') { pop(); v = num(v) ** num(range()); } return v; };
  const product = (): V => { let v = power(); while (peek() === '*' || peek() === '/') { const op = pop(), b = num(power()); v = op === '*' ? num(v) * b : b ? num(v) / b : 0; } return v; };
  const sum = (): V => { let v = product(); while (peek() === '+' || peek() === '-') { const op = pop(), b = num(product()); v = op === '+' ? num(v) + b : num(v) - b; } return v; };
  const compare = (): V => {
    const a = sum(), op = peek();
    if (['=', '<>', '>', '<', '>=', '<='].includes(op)) {
      pop(); const b = sum();
      const test = (left: any, right: any): boolean =>
        op === '=' ? String(left) === String(right) || (left !== '' && right !== '' && Number.isFinite(Number(left)) && Number.isFinite(Number(right)) && Number(left) === Number(right)) : op === '<>' ? String(left) !== String(right) :
        op === '>' ? num(left) > num(right) : op === '<' ? num(left) < num(right) : op === '>=' ? num(left) >= num(right) : num(left) <= num(right);
      if (Array.isArray(a)) return a.map((v, i) => test(v, Array.isArray(b) ? b[i] : b));
      if (Array.isArray(b)) return b.map(v => test(a, v));
      return test(a, b);
    }
    return a;
  };
  try { const v = compare(); return Array.isArray(v) ? v.join(', ') : typeof v === 'number' && Number.isFinite(v) ? v : String(v ?? ''); }
  catch { return rawExpr; }
}

function shiftFormulaReferences(formula: string, rowDelta: number, colDelta: number): string {
  return formula.replace(/(\$?)([A-Z]{1,3})(\$?)(\d+)/gi, (_m, cl, letters, rl, row) => {
    const col = letters.toUpperCase().split('').reduce((n: number, c: string) => n * 26 + c.charCodeAt(0) - 64, 0);
    const nextCol = cl ? col : Math.max(1, col + colDelta);
    const nextRow = rl ? Number(row) : Math.max(1, Number(row) + rowDelta);
    let name = '', n = nextCol;
    while (n) { const r = (n - 1) % 26; name = String.fromCharCode(65 + r) + name; n = Math.floor((n - 1) / 26); }
    return `${cl}${name}${rl}${nextRow}`;
  });
}

void shiftFormulaReferences;

function formatPreparedCellValue(
  val: unknown,
  meta: PreparedColumnMeta,
  row?: BotRow,
  columns?: ColumnDef[],
  rows?: BotRow[],
  rowIndex?: number,
): string {
  if (val === undefined || val === null || val === '') return '—';

  let resolvedVal: unknown = val;
  if (typeof val === 'string' && val.trim().startsWith('=') && row && columns) {
    resolvedVal = evaluateSimpleFormula(val, row, columns, rows, rowIndex);
  }

  if (meta.isNumeric || (meta.isFormula && typeof resolvedVal === 'number')) {
    const num =
      typeof resolvedVal === 'number'
        ? resolvedVal
        : parseFloat(String(resolvedVal).replace(/[^0-9.-]/g, ''));
    if (Number.isNaN(num)) return String(resolvedVal);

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

function computeAllColumnSums(rows: BotRow[], numericCols: ColumnDef[]): Record<string, number> {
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
      const val =
        typeof raw === 'number'
          ? raw
          : parseFloat(String(raw).replace(/[^0-9.-]/g, ''));
      if (!Number.isNaN(val) && Number.isFinite(val)) {
        sums[colId] += val;
      }
    }
  }
  return sums;
}

interface InlineCellInputProps {
  initialValue: string;
  isNumeric: boolean;
  onCommit: (val: string) => void;
  onCancel: () => void;
  onOpenWritePad: (currentDraft: string) => void;
}

const InlineCellInput: React.FC<InlineCellInputProps> = React.memo(
  ({ initialValue, isNumeric, onCommit, onCancel, onOpenWritePad }) => {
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
          type={isNumeric ? 'number' : 'text'}
          step="any"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={handleCommit}
          onKeyDown={handleKeyDown}
          autoFocus
          className="w-full h-full px-2.5 py-2 bg-transparent outline-none text-xs sm:text-sm font-medium min-w-0"
        />
        <button
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            committedRef.current = true;
            onOpenWritePad(draft);
          }}
          className="px-1.5 py-1.5 text-slate-400 hover:text-[#0D47A1] shrink-0"
          title="Open Write Pad"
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
  onToggleRowSelect: (rowId: string, checked: boolean) => void;
  onActivateCell: (rowId: string, colId: string) => void;
  onOpenWritePadCell: (rowId: string, colId: string, draftOverride?: string) => void;
  onCommitInlineCell: (rowId: string, colId: string, rawVal: string) => void;
  onCancelInlineEdit: () => void;
  onToggleCheckboxCell: (rowId: string, colId: string) => void;
  onFillFormula: (sourceRowId: string, sourceColId: string, targetRowId: string, targetColId: string) => void;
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
    onToggleRowSelect,
    onActivateCell,
    onOpenWritePadCell,
    onCommitInlineCell,
    onCancelInlineEdit,
    onToggleCheckboxCell,
    onFillFormula,
  }) => {
    return (
      <tr
        style={row._fillColor ? { backgroundColor: String(row._fillColor) } : undefined}
        className={`border-b border-gray-200 hover:bg-blue-50/40 ${
          isSelected
            ? 'bg-blue-50/90'
            : rowIndex % 2 === 1
            ? 'bg-gray-50/40'
            : 'bg-white'
        }`}
      >
        {/* Frozen Row Number Column (1, 2, 3...) */}
        <td className="sticky left-0 z-20 bg-[#F8FAFC] border-r border-gray-300 text-center font-bold text-gray-400 py-2.5 px-1">
          <div className="flex items-center justify-center gap-1">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={(e) => onToggleRowSelect(row.id, e.target.checked)}
              className="rounded text-[#1976D2] focus:ring-0 cursor-pointer"
            />
            <span className="text-[11px] text-gray-500 font-mono w-4">
              {rowIndex + 1}
            </span>
          </div>
        </td>

        {/* Cell Values */}
        {columnMetas.map((meta) => {
          const col = meta.col;
          const cellValue = row[col.id];
          const isEditing = editingColId === col.id;

          if (meta.isCheckbox) {
            return (
              <td
                key={col.id}
                className="border-r border-gray-200 px-3 py-2 text-gray-800"
                style={meta.cellStyle}
              >
                <div className="flex items-center justify-center py-1">
                  <input
                    type="checkbox"
                    checked={Boolean(cellValue)}
                    onChange={() => onToggleCheckboxCell(row.id, col.id)}
                    className="w-4 h-4 text-[#1976D2] rounded border-gray-300 focus:ring-0 cursor-pointer"
                  />
                </div>
              </td>
            );
          }

          return (
            <td
              key={col.id}
              onClick={() => {
                if (!isEditing) onActivateCell(row.id, col.id);
              }}
              onDoubleClick={() => {
                if (!meta.isDate) onOpenWritePadCell(row.id, col.id);
              }}
              draggable={typeof cellValue === 'string' && cellValue.trim().startsWith('=')}
              onDragStart={(e) => {
                if (typeof cellValue !== 'string' || !cellValue.trim().startsWith('=')) { e.preventDefault(); return; }
                e.dataTransfer.setData('application/x-tablebot-formula', JSON.stringify({ rowId: row.id, colId: col.id }));
                e.dataTransfer.effectAllowed = 'copy';
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                try {
                  const source = JSON.parse(e.dataTransfer.getData('application/x-tablebot-formula')) as { rowId: string; colId: string };
                  if (source.rowId && source.colId) onFillFormula(source.rowId, source.colId, row.id, col.id);
                } catch { /* ignore unrelated drops */ }
              }}
              className={`${columns[0]?.id === col.id ? 'sticky left-12 z-10 bg-white' : ''} border-r border-gray-200 text-gray-800 ${
                isEditing ? 'p-0 bg-blue-50' : 'px-3 py-2 cursor-text'
              }`}
              style={isEditing ? { textAlign: col.style.align || 'left', backgroundColor: '#EFF6FF' } : (columns[0]?.id === col.id ? { ...meta.cellStyle, backgroundColor: row._fillColor ? String(row._fillColor) : '#FFFFFF' } : meta.cellStyle)}
            >
              {isEditing ? (
                <InlineCellInput
                  initialValue={
                    cellValue !== undefined && cellValue !== null ? String(cellValue) : ''
                  }
                  isNumeric={meta.isNumeric}
                  onCommit={(val) => onCommitInlineCell(row.id, col.id, val)}
                  onCancel={onCancelInlineEdit}
                  onOpenWritePad={(draft) => onOpenWritePadCell(row.id, col.id, draft)}
                />
              ) : (
                <div className="flex items-center justify-between gap-1.5 group">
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
                </div>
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
    return prev.row === next.row &&
      prev.rowIndex === next.rowIndex &&
      prev.columns === next.columns &&
      prev.columnMetas === next.columnMetas &&
      prev.isSelected === next.isSelected &&
      prev.editingColId === next.editingColId &&
      prev.onToggleRowSelect === next.onToggleRowSelect &&
      prev.onActivateCell === next.onActivateCell &&
      prev.onOpenWritePadCell === next.onOpenWritePadCell &&
      prev.onCommitInlineCell === next.onCommitInlineCell &&
      prev.onCancelInlineEdit === next.onCancelInlineEdit &&
      prev.onToggleCheckboxCell === next.onToggleCheckboxCell &&
      prev.onFillFormula === next.onFillFormula &&
      (prev.allRows === next.allRows || !hasFormula);
  },
);

interface WritePadOverlayProps {
  colName: string;
  rowIndex: number;
  initialValue: string;
  isNumeric: boolean;
  columns: ColumnDef[];
  onSave: (value: string) => void;
  onClose: () => void;
}

const WritePadOverlay: React.FC<WritePadOverlayProps> = React.memo(
  ({ colName, rowIndex, initialValue, isNumeric, columns, onSave, onClose }) => {
    const [draft, setDraft] = useState(initialValue);

    useEffect(() => {
      setDraft(initialValue);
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

    return (
      <div
        className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
        onClick={onClose}
      >
        <div
          className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="bg-[#0D47A1] text-white px-4 py-3 flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">Write Pad — {colName}</div>
              <div className="text-[11px] text-blue-100">Row #{rowIndex + 1}</div>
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

          <div className="p-4 space-y-3">
            <div className="flex flex-wrap gap-1.5 items-center">
              <span className="text-[10px] font-bold uppercase text-slate-500 mr-1">fx references</span>
              {columns.map((column, index) => {
                const letters = (() => {
                  let n = index + 1, out = '';
                  while (n > 0) { const rem = (n - 1) % 26; out = String.fromCharCode(65 + rem) + out; n = Math.floor((n - 1) / 26); }
                  return out;
                })();
                return (
                  <button key={column.id} type="button"
                    onClick={() => setDraft((current) => `${current || '='}${current && !current.endsWith('=') ? '' : ''}${letters}${rowIndex + 1}`)}
                    className="px-2 py-1 rounded-md border border-blue-100 bg-blue-50 text-[10px] font-semibold text-blue-800 hover:bg-blue-100"
                    title={`Insert ${letters}${rowIndex + 1} (${column.name})`}>
                    {letters} · {column.name}
                  </button>
                );
              })}
            </div>
            {isNumeric ? (
              <input
                type="text"
                inputMode="decimal"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onSave(draft);
                  }
                }}
                autoFocus
                className="w-full px-3 py-2.5 text-base font-mono font-semibold border border-slate-300 rounded-xl focus:border-[#1976D2] outline-none"
                placeholder="Enter amount or number..."
              />
            ) : (
              <textarea
                rows={5}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    onSave(draft);
                  }
                }}
                autoFocus
                className="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl focus:border-[#1976D2] outline-none resize-y"
                placeholder="Type text or =formula..."
              />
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
    const [writePadTarget, setWritePadTarget] = useState<{
      rowId: string;
      colId: string;
      initialValue: string;
      rowIndex: number;
    } | null>(null);
    const [datePickerTarget, setDatePickerTarget] = useState<{
      rowId: string;
      colId: string;
      initialValue: string;
      rowIndex: number;
    } | null>(null);
    const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
    const [searchQuery, setSearchQuery] = useState('');
    const deferredSearchQuery = useDeferredValue(searchQuery);
    const [isSearchVisible, setIsSearchVisible] = useState(false);
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [confirmClearAll, setConfirmClearAll] = useState(false);
    const [isEditingTitle, setIsEditingTitle] = useState(false);
    const [titleValue, setTitleValue] = useState(bot.name);

    const rowSeqRef = useRef(0);
    const botRef = useRef(bot);
    botRef.current = bot;

    // Reset transient selection/editors when switching to a different bot table
    useEffect(() => {
      setEditingCell(null);
      setWritePadTarget(null);
      setDatePickerTarget(null);
      setSelectedRowIds(new Set());
      setShowMoreMenu(false);
      setConfirmClearAll(false);
      setIsEditingTitle(false);
      setTitleValue(bot.name);
    }, [bot.id]);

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

    const numericColumns = useMemo(
      () => bot.columns.filter((c) => c.type === 'amount' || c.type === 'number'),
      [bot.columns],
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

      const fresh = computeAllColumnSums(bot.rows, numericColumns);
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
    // skips update entirely when the parsed value hasn't changed, and updates columnSums in O(1).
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
        } else if (meta && meta.isNumeric) {
          const trimmed = rawVal.trim();
          if (trimmed === '') {
            parsedVal = 0;
          } else {
            const cleanNum = parseFloat(trimmed.replace(/[^0-9.-]/g, ''));
            parsedVal = Number.isNaN(cleanNum) ? 0 : cleanNum;
          }
        } else {
          parsedVal = rawVal;
        }

        const prevVal = targetRow[colId];
        if (prevVal === parsedVal) return;

        const nextRow: BotRow = { ...targetRow, [colId]: parsedVal };
        const nextRows = currentBot.rows.slice();
        nextRows[rowIdx] = nextRow;

        // O(1) incremental footer sum update without scanning any other rows
        if (sumCacheRef.current && sumCacheRef.current.rowsRef === currentBot.rows) {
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
      [colMetaById, rowIndexById, onUpdateBot],
    );

    const handleFillFormula = useCallback((sourceRowId: string, sourceColId: string, targetRowId: string, targetColId: string) => {
      const current = botRef.current;
      const sourceRowIndex = rowIndexById.get(sourceRowId);
      const targetRowIndex = rowIndexById.get(targetRowId);
      const sourceColIndex = current.columns.findIndex(c => c.id === sourceColId);
      const targetColIndex = current.columns.findIndex(c => c.id === targetColId);
      if (sourceRowIndex === undefined || targetRowIndex === undefined || sourceColIndex < 0 || targetColIndex < 0) return;
      const formula = current.rows[sourceRowIndex]?.[sourceColId];
      if (typeof formula !== 'string' || !formula.trim().startsWith('=')) return;
      // Fill only in a straight line, matching spreadsheet fill-down/fill-right behavior.
      if (sourceRowIndex !== targetRowIndex && sourceColIndex !== targetColIndex) return;
      const nextRows = current.rows.slice();
      const step = sourceRowIndex !== targetRowIndex
        ? (targetRowIndex > sourceRowIndex ? 1 : -1)
        : (targetColIndex > sourceColIndex ? 1 : -1);
      const count = Math.abs(targetRowIndex - sourceRowIndex) + Math.abs(targetColIndex - sourceColIndex);
      for (let offset = 1; offset <= count; offset++) {
        const r = sourceRowIndex + (sourceRowIndex !== targetRowIndex ? step * offset : 0);
        const c = sourceColIndex + (sourceColIndex !== targetColIndex ? step * offset : 0);
        const row = nextRows[r];
        const col = current.columns[c];
        if (!row || !col) continue;
        const shifted = shiftFormulaReferences(formula, r - sourceRowIndex, c - sourceColIndex);
        nextRows[r] = { ...row, [col.id]: shifted };
      }
      onUpdateBot({ ...current, rows: nextRows, updatedAt: new Date().toISOString() });
    }, [rowIndexById, onUpdateBot]);

    const handleActivateCell = useCallback(
      (rowId: string, colId: string) => {
        const currentBot = botRef.current;
        const meta = colMetaById.get(colId);
        const rowIdx = rowIndexById.get(rowId);
        if (rowIdx === undefined) return;
        const row = currentBot.rows[rowIdx];
        if (!row) return;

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
      [colMetaById, rowIndexById],
    );

    const handleOpenWritePadCell = useCallback(
      (rowId: string, colId: string, draftOverride?: string) => {
        const currentBot = botRef.current;
        const rowIdx = rowIndexById.get(rowId);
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
        setWritePadTarget({
          rowId,
          colId,
          initialValue: val,
          rowIndex: rowIdx,
        });
      },
      [rowIndexById],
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

    const handleDeleteSelectedRows = useCallback(() => {
      if (selectedRowIds.size === 0) return;
      const currentBot = botRef.current;
      const deletedRows: BotRow[] = [];
      const nextRows: BotRow[] = [];

      for (let i = 0; i < currentBot.rows.length; i++) {
        const r = currentBot.rows[i];
        if (selectedRowIds.has(r.id)) deletedRows.push(r);
        else nextRows.push(r);
      }

      if (deletedRows.length === 0) {
        setSelectedRowIds(new Set());
        return;
      }

      if (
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

      setSelectedRowIds(new Set());
      onUpdateBot({
        ...currentBot,
        rows: nextRows,
        updatedAt: new Date().toISOString(),
      });
    }, [selectedRowIds, numericColumns, onUpdateBot]);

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
    const datePickerMeta = datePickerTarget
      ? colMetaById.get(datePickerTarget.colId)
      : undefined;

    return (
      <div className="min-h-screen flex flex-col bg-[#F4F6F9] select-none">
        {/* Top App Bar (Deep royal blue #0D47A1) */}
        <header className="sticky top-0 z-40 bg-[#0D47A1] text-white shadow-md">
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
                  {bot.rows.length} records • Tap any header to edit properties
                </span>
              </div>
            </div>

            {/* Right Action Icons */}
            <div className="flex items-center gap-1">
              {selectedRowIds.size > 0 ? (
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-1 text-[11px] text-white" title="Set selected row fill color">
                    <span className="hidden sm:inline">Row color</span>
                    <input type="color" defaultValue="#FFF2CC" onChange={(e) => {
                      const current = botRef.current;
                      const color = e.target.value;
                      const nextRows = current.rows.map((r) => selectedRowIds.has(r.id) ? ({ ...r, _fillColor: color } as BotRow) : r);
                      onUpdateBot({ ...current, rows: nextRows, updatedAt: new Date().toISOString() });
                    }} className="w-7 h-7 rounded cursor-pointer border-0 bg-transparent" />
                  </label>
                  <button onClick={() => {
                    const current = botRef.current;
                    const nextRows = current.rows.map((r) => {
                      if (!selectedRowIds.has(r.id)) return r;
                      const { _fillColor, ...rest } = r as BotRow & { _fillColor?: string };
                      return rest as BotRow;
                    });
                    onUpdateBot({ ...current, rows: nextRows, updatedAt: new Date().toISOString() });
                  }} className="px-2 py-1 bg-white/15 hover:bg-white/25 text-white rounded-md text-xs">Clear color</button>
                  <button
                    onClick={handleDeleteSelectedRows}
                  className="px-2.5 py-1 bg-red-600 hover:bg-red-700 text-white rounded-md text-xs font-semibold flex items-center gap-1.5 transition shadow-xs"
                >
                  <Trash2 size={15} />
                  <span>Delete ({selectedRowIds.size})</span>
                  </button>
                </div>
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
        <div className="flex-1 overflow-x-auto overflow-y-auto pb-20 relative">
          <table className="w-full border-collapse text-xs sm:text-sm bg-white">
            {/* Sticky Column Headers */}
            <thead>
              <tr className="bg-[#F8FAFC] border-b border-gray-300 text-gray-700 select-none">
                {/* Frozen Left Row Number Header */}
                <th className="sticky left-0 z-30 bg-[#F1F5F9] w-12 min-w-[48px] max-w-[48px] border-r border-b border-gray-300 text-center font-bold text-gray-500 py-3">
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
                {columnMetas.map((meta) => (
                  <th
                    key={meta.col.id}
                    onClick={() => onOpenColumnProperties(meta.col)}
                    style={meta.widthStyle}
                    className={`${bot.columns[0]?.id === meta.col.id ? 'sticky left-12 z-40 bg-[#F8FAFC]' : ''} border-r border-b border-gray-300 px-3 py-3 text-left font-bold text-gray-800 hover:bg-blue-50/70 transition cursor-pointer group`}
                    title="Tap to Edit Column Properties"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate group-hover:text-[#0D47A1]">
                        {meta.col.name}
                      </span>
                      <span className="text-[10px] font-mono uppercase bg-gray-200/80 group-hover:bg-blue-200 text-gray-600 px-1 py-0.5 rounded">
                        {meta.col.type}
                      </span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>

            {/* Memoized Table Body — only affected rows re-render */}
            <tbody>
              {visibleRows.map((row, rowIndex) => (
                <MemoTableRow
                  key={row.id}
                  row={row}
                  rowIndex={rowIndexById.get(row.id) ?? rowIndex}
                  allRows={bot.rows}
                  columns={bot.columns}
                  columnMetas={columnMetas}
                  isSelected={selectedRowIds.has(row.id)}
                  editingColId={
                    editingCell && editingCell.rowId === row.id ? editingCell.colId : null
                  }
                  onToggleRowSelect={handleToggleRowSelect}
                  onActivateCell={handleActivateCell}
                  onOpenWritePadCell={handleOpenWritePadCell}
                  onCommitInlineCell={handleCommitInlineCell}
                  onCancelInlineEdit={handleCancelInlineEdit}
                  onToggleCheckboxCell={handleToggleCheckboxCell}
                  onFillFormula={handleFillFormula}
                />
              ))}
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
        <footer className="sticky bottom-14 z-30 bg-[#0D47A1] text-white shadow-lg border-t border-blue-900">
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

        {/* Write Pad Overlay (isolated state so typing/closing never re-renders table) */}
        {writePadTarget && writePadMeta && (
          <WritePadOverlay
            colName={writePadMeta.col.name}
            rowIndex={writePadTarget.rowIndex}
            initialValue={writePadTarget.initialValue}
            isNumeric={writePadMeta.isNumeric}
            columns={bot.columns}
            onSave={handleWritePadSave}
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
