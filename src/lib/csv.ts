/**
 * CSV para planilha (Excel/LibreOffice em pt-BR): separador ";", vírgula decimal, BOM UTF-8 e CRLF.
 * Texto que começa com = + - @ (fórmula) ganha um apóstrofo; número fica número, inclusive negativo.
 */
export function celula(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v).replace('.', ',') : '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (typeof v === 'string' && /^-?\d+\.\d+$/.test(s)) return s.replace('.', ',');   // numeric do pg chega como texto
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export type Coluna<T> = [titulo: string, valor: (linha: T) => unknown];

/** Monta o arquivo: cabeçalho e uma linha por registro. */
export function paraCsv<T>(colunas: Coluna<T>[], linhas: T[]): string {
  const out = [colunas.map(([t]) => celula(t)).join(';'), ...linhas.map((l) => colunas.map(([, f]) => celula(f(l))).join(';'))];
  return '﻿' + out.join('\r\n') + '\r\n';
}
