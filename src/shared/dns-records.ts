// Registros locales del mini-DNS en texto: una línea por registro, «nombre [TIPO] valor [TTL]».
// Se usa en la interfaz (para validar al guardar) y en el servidor.
import type { DnsRecord, DnsRecordType } from './types';

const TYPES: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'PTR', 'TXT', 'MX'];

export function isIPv4(s: string): boolean {
  return /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(s);
}

/** Convierte una IPv6 (también con «::» o IPv4 al final) en sus 8 grupos, o null si no es válida. */
export function ipv6Groups(s: string): number[] | null {
  if (!/^[0-9a-fA-F:.]+$/.test(s) || s.split('::').length > 2) return null;
  let tail: number[] = [];
  let txt = s;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    if (!isIPv4(v4[1])) return null;
    const o = v4[1].split('.').map(Number);
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    txt = s.slice(0, -v4[1].length);
    if (txt.endsWith(':') && !txt.endsWith('::')) txt = txt.slice(0, -1);
  }
  const parse = (part: string) => (part === '' ? [] : part.split(':'));
  const [headTxt, restTxt] = txt.includes('::') ? txt.split('::') : [txt, undefined];
  const head = parse(headTxt);
  const rest = restTxt === undefined ? [] : parse(restTxt);
  const all = [...head, ...rest];
  if (all.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const known = all.length + tail.length;
  if (restTxt === undefined ? known !== 8 : known > 7) return null;
  const fill = 8 - known;
  return [...head.map((g) => parseInt(g, 16)), ...Array(restTxt === undefined ? 0 : fill).fill(0), ...rest.map((g) => parseInt(g, 16)), ...tail];
}

export const isIPv6 = (s: string): boolean => ipv6Groups(s) !== null;

const LABEL = /^(\*|[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)$/i;

export function validName(name: string): boolean {
  if (name === '@') return true;
  const n = name.replace(/\.$/, '');
  if (!n || n.length > 253) return false;
  const labels = n.split('.');
  return labels.every((l, i) => LABEL.test(l) && (l !== '*' || i === 0));
}

/** Lee los registros. Lanza un error con el número de línea si alguno no es válido. */
export function parseDnsRecords(text: string): DnsRecord[] {
  const out: DnsRecord[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/(^|\s)[#;].*$/, '').trim();
    if (!line) continue;
    const bad = (why: string) => new Error(`Registro no válido en la línea ${i + 1}: ${why}.`);
    const tokens = line.split(/\s+/);
    let name = tokens.shift()!;
    // Formato del archivo hosts: «IP nombre».
    if ((isIPv4(name) || isIPv6(name)) && tokens.length === 1 && validName(tokens[0])) {
      const ip = name;
      name = tokens[0];
      tokens[0] = ip;
    }
    if (!validName(name)) throw bad(`«${name}» no es un nombre válido`);
    let type: DnsRecordType;
    const t = tokens[0]?.toUpperCase();
    if (TYPES.includes(t as DnsRecordType)) {
      type = t as DnsRecordType;
      tokens.shift();
    } else if (tokens[0] && isIPv4(tokens[0])) type = 'A';
    else if (tokens[0] && isIPv6(tokens[0])) type = 'AAAA';
    else throw bad('usa «nombre [A|AAAA|CNAME|PTR|TXT|MX] valor [TTL]»');
    const rec: DnsRecord = { name, type, value: '' };
    if (type === 'TXT') {
      let rest = line.slice(line.toUpperCase().indexOf('TXT', name.length) + 3).trim();
      const ttl = /\s(\d+)$/.exec(rest);
      if (ttl && /^".*"\s+\d+$/.test(rest)) {
        rec.ttl = Number(ttl[1]);
        rest = rest.slice(0, ttl.index).trim();
      }
      rec.value = rest.replace(/^"(.*)"$/, '$1');
      if (!rec.value) throw bad('falta el texto');
      if (new TextEncoder().encode(rec.value).length > 1000) throw bad('el texto es demasiado largo');
      out.push(rec);
      continue;
    }
    if (type === 'MX') {
      const pr = tokens.shift();
      if (!pr || !/^\d+$/.test(pr) || Number(pr) > 65535) throw bad('MX necesita «prioridad servidor», p. ej. «MX 10 correo»');
      rec.priority = Number(pr);
    }
    const value = tokens.shift();
    if (!value) throw bad('falta el valor');
    if (type === 'A' && !isIPv4(value)) throw bad(`«${value}» no es una IPv4`);
    if (type === 'AAAA' && !isIPv6(value)) throw bad(`«${value}» no es una IPv6`);
    if ((type === 'CNAME' || type === 'PTR' || type === 'MX') && (!validName(value) || value.includes('*'))) throw bad(`«${value}» no es un nombre válido`);
    rec.value = value;
    if (tokens.length) {
      const ttl = tokens.shift()!;
      if (!/^\d+$/.test(ttl) || Number(ttl) > 2147483647) throw bad(`«${ttl}» no es un TTL válido`);
      rec.ttl = Number(ttl);
    }
    if (tokens.length) throw bad(`sobra «${tokens.join(' ')}»`);
    out.push(rec);
  }
  return out;
}

export function formatDnsRecords(list: DnsRecord[]): string {
  return list.map((r) => {
    const value = r.type === 'TXT' ? `"${r.value}"` : r.type === 'MX' ? `${r.priority ?? 10} ${r.value}` : r.value;
    return `${r.name} ${r.type} ${value}${r.ttl !== undefined ? ` ${r.ttl}` : ''}`;
  }).join('\n');
}
