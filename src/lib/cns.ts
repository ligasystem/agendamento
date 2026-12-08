/**
 * Cartão Nacional de Saúde (CNS): 15 dígitos. Definitivo (começa com 1 ou 2) é derivado do PIS (11 dígitos)
 * com dígito verificador; provisório (7, 8 ou 9) vale quando a soma ponderada é múltipla de 11.
 */
export function cnsValido(valor: string): boolean {
  const c = valor.replace(/\D/g, '');
  if (c.length !== 15) return false;
  const d = [...c].map(Number);
  if (c[0] === '1' || c[0] === '2') {
    const pis = c.slice(0, 11);
    let soma = d.slice(0, 11).reduce((s, n, i) => s + n * (15 - i), 0);
    let dv = 11 - (soma % 11);
    if (dv === 11) dv = 0;
    if (dv === 10) { soma += 2; dv = 11 - (soma % 11); return c === `${pis}001${dv}`; }
    return c === `${pis}000${dv}`;
  }
  if ('789'.includes(c[0])) return d.reduce((s, n, i) => s + n * (15 - i), 0) % 11 === 0;
  return false;
}
