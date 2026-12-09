/** Formata um instante no fuso do tenant: "09/12/2026 08:00" */
export function fmtLocal(d: Date | string, tz: string): string {
  const dt = typeof d === 'string' ? new Date(d) : d;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(dt).replace(',', '');
}

export function weekdayLocal(d: Date | string, tz: string): string {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: tz, weekday: 'long' }).format(new Date(d));
}

export const maskCpf = (cpf?: string | null) => (cpf ? `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**` : null);
/** Telefone para logs e auditoria: só os 4 últimos dígitos. */
export const maskPhone = (tel?: string | null) => (tel ? `***${tel.slice(-4)}` : null);

export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10 || digits.length === 11) return `+55${digits}`; // nacional sem DDI
  return `+${digits}`;
}

export function isValidCpf(raw: string): boolean {
  const cpf = raw.replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const calc = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(cpf[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(cpf[9]) && calc(10) === Number(cpf[10]);
}
