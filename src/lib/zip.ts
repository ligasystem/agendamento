/**
 * ZIP sem compressão (método 0, "store"), escrito à mão para não trazer dependência (ADR-079).
 * Planilhas CSV pequenas: o tamanho importa menos que abrir em qualquer descompactador. Nomes em UTF-8 (bit 11),
 * data e hora DOS do momento da geração, CRC-32 de cada arquivo. Limite: arquivos e total abaixo de 4 GiB (sem ZIP64).
 */
const TABELA = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = TABELA[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Data e hora DOS (resolução de 2 s), a partir de uma data no fuso do hospital já convertida em campos. */
function dos(d: { ano: number; mes: number; dia: number; hora: number; min: number; seg: number }) {
  return { data: ((Math.max(d.ano, 1980) - 1980) << 9) | (d.mes << 5) | d.dia, hora: (d.hora << 11) | (d.min << 5) | Math.floor(d.seg / 2) };
}

export type ArquivoZip = { nome: string; conteudo: string | Uint8Array };

export function zip(arquivos: ArquivoZip[], quando = new Date(), fuso = 'UTC'): Buffer {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(quando).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  const { data, hora } = dos({ ano: p.year, mes: p.month, dia: p.day, hora: p.hour, min: p.minute, seg: p.second });
  const locais: Buffer[] = [], centrais: Buffer[] = [];
  let offset = 0;
  for (const a of arquivos) {
    const nome = Buffer.from(a.nome, 'utf8');
    const corpo = typeof a.conteudo === 'string' ? Buffer.from(a.conteudo, 'utf8') : Buffer.from(a.conteudo);
    const crc = crc32(corpo);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(0x0800, 6); loc.writeUInt16LE(0, 8);
    loc.writeUInt16LE(hora, 10); loc.writeUInt16LE(data, 12); loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(corpo.length, 18); loc.writeUInt32LE(corpo.length, 22); loc.writeUInt16LE(nome.length, 26); loc.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(hora, 12); cen.writeUInt16LE(data, 14); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(corpo.length, 20); cen.writeUInt32LE(corpo.length, 24);
    cen.writeUInt16LE(nome.length, 28); cen.writeUInt16LE(0, 30); cen.writeUInt16LE(0, 32); cen.writeUInt16LE(0, 34); cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38); cen.writeUInt32LE(offset, 42);
    locais.push(loc, nome, corpo);
    centrais.push(cen, nome);
    offset += loc.length + nome.length + corpo.length;
  }
  const central = Buffer.concat(centrais);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0); fim.writeUInt16LE(0, 4); fim.writeUInt16LE(0, 6);
  fim.writeUInt16LE(arquivos.length, 8); fim.writeUInt16LE(arquivos.length, 10);
  fim.writeUInt32LE(central.length, 12); fim.writeUInt32LE(offset, 16); fim.writeUInt16LE(0, 20);
  return Buffer.concat([...locais, central, fim]);
}
