// Google จำลอง (Sheets, Properties, Cache, Lock) ที่รัน Code.gs ตัวจริง ใช้ร่วมกันในหลายไฟล์ทดสอบ
import { readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import vm from 'node:vm';

const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');

export function fakeGoogle() {
  const props = new Map(), cache = new Map(), sheets = new Map();
  const sheet = () => {
    const cells = [];
    const range = (row, col, n = 1, width = 1) => ({
      getValues: () => Array.from({ length: n }, (_, i) => Array.from({ length: width }, (_, j) => cells[row - 1 + i]?.[col - 1 + j] ?? '')),
      setValues(values) { values.forEach((r, i) => r.forEach((v, j) => { (cells[row - 1 + i] ||= [])[col - 1 + j] = v; })); return this; },
      setNumberFormat() { return this; }, setNumberFormats() { return this; }, setFontWeight() { return this; }, setFormula() { return this; }
    });
    return { cells, getRange: (a, ...rest) => (typeof a === 'string' ? range(1, 1) : range(a, ...rest)), getLastRow: () => cells.length,
      getMaxRows: () => 1000, insertRowsAfter() {}, setFrozenRows() {} };
  };
  const book = {
    getId: () => 'book', setSpreadsheetTimeZone() {}, getSheetByName: (name) => sheets.get(name) || null,
    insertSheet: (name) => sheets.set(name, sheet()).get(name)
  };
  const context = vm.createContext({
    console: { log() {}, error: console.error },
    SpreadsheetApp: { getActiveSpreadsheet: () => book, openById: () => book, flush() {} },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, String(v)),
      deleteProperty: (k) => props.delete(k), getProperties: () => Object.fromEntries(props) }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v), remove: (k) => cache.delete(k) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ContentService: { MimeType: {}, createTextOutput: (s) => ({ setMimeType: () => s }) },
    Utilities: { getUuid: randomUUID, formatDate: (d) => d.toISOString().slice(0, 10),
      computeHmacSha256Signature: (v, k) => createHmac('sha256', k).update(v).digest(), base64Encode: (b) => Buffer.from(b).toString('base64') }
  });
  vm.runInContext(source, context);
  return { context, props, sheets, rows: (name) => sheets.get(name).cells.slice(1) };
}
