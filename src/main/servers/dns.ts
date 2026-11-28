// Mini-DNS (RFC 1035) por UDP y TCP: registros locales A/AAAA/CNAME/PTR/TXT/MX, PTR automáticos para
// las IP de los registros, nombres de las concesiones del DHCP integrado y reenvío opcional del resto a
// otro DNS. Pensado para laboratorios y redes pequeñas: no es un resolvedor recursivo completo.
import { createSocket, Socket, RemoteInfo } from 'node:dgram';
import { createServer, Server, Socket as TcpSocket, connect, isIP } from 'node:net';
import { getServers } from 'node:dns';
import { networkInterfaces } from 'node:os';
import { randomInt } from 'node:crypto';
import { BuiltinServer, friendlyListenError } from './common';
import { ipv6Groups, isIPv4 } from '../../shared/dns-records';
import type { DhcpLease, DnsRecord, DnsStats, ServerConfig, ServerStatus } from '../../shared/types';

export const TYPE: Record<string, number> = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, OPT: 41, ANY: 255 };
export const TYPE_NAME: Record<number, string> = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [v, k]));
export const RCODE = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 } as const;
const RCODE_NAME: Record<number, string> = Object.fromEntries(Object.entries(RCODE).map(([k, v]) => [v, k]));
const CLASS_IN = 1;
const EDNS_SIZE = 1232;
const FORWARD_TIMEOUT_MS = 2500;
const MAX_INFLIGHT = 256;
const LEASE_TTL = 60;
const typeName = (t: number) => TYPE_NAME[t] || `TYPE${t}`;

// ------------------------------------------------------------------ formato de los mensajes

export interface DnsQuestion {
  name: string;
  type: number;
  cls: number;
}

/** Registro de recurso ya decodificado. `data` depende del tipo; los tipos desconocidos van en crudo. */
export interface DnsRR {
  name: string;
  type: number;
  cls: number;
  ttl: number;
  data: string | string[] | Buffer | { priority: number; exchange: string } | Record<string, string | number>;
}

export interface DnsMessage {
  id: number;
  flags: number;
  questions: DnsQuestion[];
  answers: DnsRR[];
  authority: DnsRR[];
  /** Tamaño UDP anunciado por EDNS (OPT), si lo hay. */
  ednsSize?: number;
}

export const opcodeOf = (flags: number) => (flags >> 11) & 15;
export const rcodeOf = (flags: number) => flags & 15;

export function readName(b: Buffer, off: number): { name: string; next: number } {
  const labels: string[] = [];
  let next = -1;
  let jumps = 0;
  let len = 0;
  for (;;) {
    if (off >= b.length) throw new Error('nombre truncado');
    const l = b[off];
    if ((l & 0xc0) === 0xc0) {
      if (off + 1 >= b.length || ++jumps > 32) throw new Error('puntero no válido');
      if (next < 0) next = off + 2;
      off = ((l & 0x3f) << 8) | b[off + 1];
      continue;
    }
    if (l & 0xc0) throw new Error('etiqueta no válida');
    if (l === 0) {
      if (next < 0) next = off + 1;
      break;
    }
    if (off + 1 + l > b.length || (len += l + 1) > 255) throw new Error('nombre demasiado largo');
    labels.push(b.toString('latin1', off + 1, off + 1 + l));
    off += 1 + l;
  }
  return { name: labels.join('.'), next };
}

export function encodeName(name: string): Buffer {
  const n = name.replace(/\.$/, '');
  if (!n) return Buffer.from([0]);
  const parts: Buffer[] = [];
  for (const l of n.split('.')) {
    const lb = Buffer.from(l, 'latin1');
    if (!lb.length || lb.length > 63) throw new Error(`etiqueta no válida en ${name}`);
    parts.push(Buffer.from([lb.length]), lb);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function ip6Bytes(ip: string): Buffer {
  const g = ipv6Groups(ip);
  if (!g) throw new Error(`IPv6 no válida: ${ip}`);
  const b = Buffer.alloc(16);
  g.forEach((v, i) => b.writeUInt16BE(v, i * 2));
  return b;
}

function ip6Text(b: Buffer): string {
  const g: string[] = [];
  for (let i = 0; i < 16; i += 2) g.push(b.readUInt16BE(i).toString(16));
  // Comprime la racha de ceros más larga (RFC 5952).
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j < 8 && g[j] === '0') j++;
    if (j - i > bestLen) [best, bestLen] = [i, j - i];
  }
  if (best < 0) return g.join(':');
  return `${g.slice(0, best).join(':')}::${g.slice(best + bestLen).join(':')}`;
}

function decodeRdata(b: Buffer, off: number, len: number, type: number): DnsRR['data'] {
  const end = off + len;
  if (end > b.length) throw new Error('datos truncados');
  const raw = b.subarray(off, end);
  switch (type) {
    case TYPE.A:
      return len === 4 ? [...raw].join('.') : Buffer.from(raw);
    case TYPE.AAAA:
      return len === 16 ? ip6Text(raw) : Buffer.from(raw);
    case TYPE.CNAME:
    case TYPE.NS:
    case TYPE.PTR:
      return readName(b, off).name;
    case TYPE.MX:
      return { priority: b.readUInt16BE(off), exchange: readName(b, off + 2).name };
    case TYPE.TXT: {
      const out: string[] = [];
      for (let i = off; i < end; ) {
        const l = b[i];
        out.push(b.toString('utf8', i + 1, Math.min(end, i + 1 + l)));
        i += 1 + l;
      }
      return out;
    }
    case TYPE.SRV:
      return { priority: b.readUInt16BE(off), weight: b.readUInt16BE(off + 2), port: b.readUInt16BE(off + 4), target: readName(b, off + 6).name };
    case TYPE.SOA: {
      const m = readName(b, off);
      const r = readName(b, m.next);
      const o = r.next;
      return { mname: m.name, rname: r.name, serial: b.readUInt32BE(o), refresh: b.readUInt32BE(o + 4), retry: b.readUInt32BE(o + 8), expire: b.readUInt32BE(o + 12), minimum: b.readUInt32BE(o + 16) };
    }
  }
  return Buffer.from(raw);
}

export function encodeRdata(rr: DnsRR): Buffer {
  const d = rr.data;
  if (Buffer.isBuffer(d)) return d;
  const u16 = (n: number) => { const x = Buffer.alloc(2); x.writeUInt16BE(n); return x; };
  const u32 = (n: number) => { const x = Buffer.alloc(4); x.writeUInt32BE(n >>> 0); return x; };
  switch (rr.type) {
    case TYPE.A:
      return Buffer.from((d as string).split('.').map(Number));
    case TYPE.AAAA:
      return ip6Bytes(d as string);
    case TYPE.CNAME:
    case TYPE.NS:
    case TYPE.PTR:
      return encodeName(d as string);
    case TYPE.MX: {
      const mx = d as { priority: number; exchange: string };
      return Buffer.concat([u16(mx.priority), encodeName(mx.exchange)]);
    }
    case TYPE.TXT: {
      const parts: Buffer[] = [];
      for (const s of d as string[]) {
        const t = Buffer.from(s, 'utf8');
        // Cada cadena de un TXT tiene como mucho 255 bytes: las largas se trocean.
        for (let i = 0; i < t.length || i === 0; i += 255) {
          const c = t.subarray(i, i + 255);
          parts.push(Buffer.from([c.length]), c);
          if (!t.length) break;
        }
      }
      return Buffer.concat(parts);
    }
    case TYPE.SRV: {
      const s = d as Record<string, number | string>;
      return Buffer.concat([u16(s.priority as number), u16(s.weight as number), u16(s.port as number), encodeName(s.target as string)]);
    }
    case TYPE.SOA: {
      const s = d as Record<string, number | string>;
      return Buffer.concat([encodeName(s.mname as string), encodeName(s.rname as string), ...['serial', 'refresh', 'retry', 'expire', 'minimum'].map((k) => u32(s[k] as number))]);
    }
  }
  throw new Error(`no se puede codificar el tipo ${rr.type}`);
}

function encodeRR(rr: DnsRR): Buffer {
  const rdata = encodeRdata(rr);
  const h = Buffer.alloc(10);
  h.writeUInt16BE(rr.type, 0);
  h.writeUInt16BE(rr.cls, 2);
  h.writeUInt32BE(rr.ttl >>> 0, 4);
  h.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeName(rr.name), h, rdata]);
}

function encodeQuestion(q: DnsQuestion): Buffer {
  const t = Buffer.alloc(4);
  t.writeUInt16BE(q.type, 0);
  t.writeUInt16BE(q.cls, 2);
  return Buffer.concat([encodeName(q.name), t]);
}

export function parseMessage(b: Buffer): DnsMessage {
  if (b.length < 12) throw new Error('mensaje demasiado corto');
  const qd = b.readUInt16BE(4);
  const an = b.readUInt16BE(6);
  const ns = b.readUInt16BE(8);
  const ar = b.readUInt16BE(10);
  let off = 12;
  const questions: DnsQuestion[] = [];
  for (let i = 0; i < qd; i++) {
    const n = readName(b, off);
    if (n.next + 4 > b.length) throw new Error('pregunta truncada');
    questions.push({ name: n.name, type: b.readUInt16BE(n.next), cls: b.readUInt16BE(n.next + 2) });
    off = n.next + 4;
  }
  const msg: DnsMessage = { id: b.readUInt16BE(0), flags: b.readUInt16BE(2), questions, answers: [], authority: [] };
  const sections: (DnsRR[] | null)[] = [msg.answers, msg.authority, null];
  const counts = [an, ns, ar];
  for (let s = 0; s < 3; s++) {
    for (let i = 0; i < counts[s]; i++) {
      const n = readName(b, off);
      if (n.next + 10 > b.length) throw new Error('registro truncado');
      const type = b.readUInt16BE(n.next);
      const cls = b.readUInt16BE(n.next + 2);
      const ttl = b.readUInt32BE(n.next + 4);
      const len = b.readUInt16BE(n.next + 8);
      const rd = n.next + 10;
      if (rd + len > b.length) throw new Error('registro truncado');
      if (type === TYPE.OPT) msg.ednsSize = Math.max(512, cls);
      else if (sections[s]) sections[s]!.push({ name: n.name, type, cls, ttl, data: decodeRdata(b, rd, len, type) });
      off = rd + len;
    }
  }
  return msg;
}

export interface BuildOptions {
  id: number;
  flags: number;
  questions: DnsQuestion[];
  answers?: DnsRR[];
  authority?: DnsRR[];
  edns?: boolean;
  /** Tamaño máximo (UDP): si no cabe se marca TC y se mandan sólo las preguntas. */
  maxSize?: number;
}

export function buildMessage(o: BuildOptions): Buffer {
  const opt = o.edns ? Buffer.from([0, 0, TYPE.OPT, EDNS_SIZE >> 8, EDNS_SIZE & 255, 0, 0, 0, 0, 0, 0]) : Buffer.alloc(0);
  const build = (answers: DnsRR[], authority: DnsRR[], flags: number) => {
    const h = Buffer.alloc(12);
    h.writeUInt16BE(o.id, 0);
    h.writeUInt16BE(flags, 2);
    h.writeUInt16BE(o.questions.length, 4);
    h.writeUInt16BE(answers.length, 6);
    h.writeUInt16BE(authority.length, 8);
    h.writeUInt16BE(o.edns ? 1 : 0, 10);
    return Buffer.concat([h, ...o.questions.map(encodeQuestion), ...answers.map(encodeRR), ...authority.map(encodeRR), opt]);
  };
  const full = build(o.answers || [], o.authority || [], o.flags);
  if (!o.maxSize || full.length <= o.maxSize) return full;
  return build([], [], o.flags | 0x0200);
}

/** Pregunta nueva para un nombre (al seguir un CNAME hacia fuera o en las pruebas). */
export function buildQuery(name: string, type: number, id = randomInt(65536), rd = true): Buffer {
  return buildMessage({ id, flags: rd ? 0x0100 : 0, questions: [{ name, type, cls: CLASS_IN }] });
}

// ------------------------------------------------------------------ zona local

const norm = (n: string) => n.toLowerCase().replace(/\.$/, '');

export function reverseName(ip: string): string | null {
  if (isIPv4(ip)) return `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
  const g = ipv6Groups(ip);
  if (!g) return null;
  return `${g.map((x) => x.toString(16).padStart(4, '0')).join('').split('').reverse().join('.')}.ip6.arpa`;
}

/** Convierte el nombre de equipo de una concesión DHCP en una etiqueta DNS válida. */
export function hostLabel(hostname: string): string | null {
  const l = hostname.toLowerCase().split('.')[0].replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return l || null;
}

export interface DnsSettings {
  records: DnsRecord[];
  domain?: string;
  ttl: number;
  forward: boolean;
  dhcpNames: boolean;
}

type Lookup = DnsRR[] | 'nx' | undefined;

export class DnsZone {
  private names = new Map<string, DnsRR[]>();
  private wild = new Map<string, DnsRR[]>();
  readonly domain?: string;

  constructor(readonly s: DnsSettings, private leases: () => DhcpLease[] = () => []) {
    this.domain = s.domain ? norm(s.domain) : undefined;
    const add = (map: Map<string, DnsRR[]>, name: string, rr: DnsRR) => {
      const list = map.get(name) || [];
      if (!list.some((x) => x.type === rr.type && JSON.stringify(x.data) === JSON.stringify(rr.data))) list.push(rr);
      map.set(name, list);
    };
    for (const r of s.records) {
      const name = this.absolute(r.name);
      const ttl = r.ttl ?? s.ttl;
      const type = TYPE[r.type];
      const data: DnsRR['data'] = r.type === 'TXT' ? [r.value] : r.type === 'MX' ? { priority: r.priority ?? 10, exchange: this.absolute(r.value) }
        : r.type === 'CNAME' || r.type === 'PTR' ? this.absolute(r.value) : r.type === 'AAAA' ? ip6Text(ip6Bytes(r.value)) : r.value;
      if (name.startsWith('*.')) add(this.wild, name.slice(2), { name, type, cls: CLASS_IN, ttl, data });
      else add(this.names, name, { name, type, cls: CLASS_IN, ttl, data });
      // PTR automático para cada A/AAAA (salvo que ya haya uno escrito a mano para esa IP).
      if ((r.type === 'A' || r.type === 'AAAA') && !name.startsWith('*.')) {
        const rev = reverseName(r.value)!;
        if (!s.records.some((x) => x.type === 'PTR' && this.absolute(x.name) === rev)) add(this.names, rev, { name: rev, type: TYPE.PTR, cls: CLASS_IN, ttl, data: name });
      }
    }
    for (const [n, list] of this.names) {
      if (list.some((x) => x.type === TYPE.CNAME) && list.length > 1) throw new Error(`«${n}» tiene un CNAME y otros registros: un CNAME debe ir solo.`);
    }
  }

  /** Completa con el dominio local los nombres sin punto. */
  absolute(name: string): string {
    if (name === '@') {
      if (!this.domain) throw new Error('«@» necesita un dominio local.');
      return this.domain;
    }
    const n = norm(name);
    // En un comodín se completa lo que va detrás («*.dev» → *.dev.lab).
    if (n === '*' || n.startsWith('*.')) return n === '*' ? (this.domain ? `*.${this.domain}` : '*') : `*.${this.absolute(name.slice(2))}`;
    if (name.endsWith('.') || !this.domain || n.includes('.')) return n;
    return `${n}.${this.domain}`;
  }

  inDomain(name: string): boolean {
    return !!this.domain && (name === this.domain || name.endsWith(`.${this.domain}`));
  }

  private leaseRecords(name: string): DnsRR[] | undefined {
    if (!this.s.dhcpNames) return undefined;
    const now = Date.now();
    const out: DnsRR[] = [];
    for (const l of this.leases()) {
      if (!l.hostname || l.offered || (l.expires && l.expires <= now)) continue;
      const label = hostLabel(l.hostname);
      if (!label) continue;
      const fqdn = this.domain ? `${label}.${this.domain}` : label;
      if (fqdn === name) out.push({ name, type: TYPE.A, cls: CLASS_IN, ttl: LEASE_TTL, data: l.ip });
      else if (reverseName(l.ip) === name) out.push({ name, type: TYPE.PTR, cls: CLASS_IN, ttl: LEASE_TTL, data: fqdn });
    }
    return out.length ? out : undefined;
  }

  /** Registros locales de un nombre; 'nx' si es del dominio local y no existe; undefined si no es nuestro. */
  lookup(qname: string): Lookup {
    const asked = norm(qname);
    const as = (list: DnsRR[]) => list.map((r) => ({ ...r, name: asked }));
    let name = asked;
    // Un nombre de una sola etiqueta («router») se busca también dentro del dominio local.
    if (this.domain && name && !name.includes('.') && !this.names.has(name)) name = `${name}.${this.domain}`;
    const own = this.names.get(name);
    if (own) return as(own);
    const lease = this.leaseRecords(name);
    if (lease) return as(lease);
    for (let parent = name; parent.includes('.'); ) {
      parent = parent.slice(parent.indexOf('.') + 1);
      const w = this.wild.get(parent);
      if (w) return as(w);
      if (this.names.has(parent)) break; // un nombre que existe corta el comodín de más arriba
    }
    // Existe (tiene nombres por debajo) pero sin datos propios: respuesta vacía.
    if (this.hasBelow(name)) return [];
    if (this.inDomain(name)) return 'nx';
    return undefined;
  }

  /** ¿Hay registros por debajo de este nombre? (entonces existe aunque no tenga datos propios). */
  private hasBelow(name: string): boolean {
    if (this.domain === name) return true;
    for (const n of this.names.keys()) if (n.endsWith(`.${name}`)) return true;
    for (const n of this.wild.keys()) if (n === name || n.endsWith(`.${name}`)) return true;
    return false;
  }
}

// ------------------------------------------------------------------ resolución

export type Forwarder = (query: Buffer, tcp: boolean) => Promise<{ reply: Buffer; via: string } | null>;

export interface HandleResult {
  reply: Buffer | null;
  source?: 'local' | 'forward' | 'failed';
  log?: string;
}

const summary = (rrs: DnsRR[]) => rrs.slice(0, 4).map((r) => (r.type === TYPE.CNAME ? `CNAME ${r.data}` : r.type === TYPE.MX ? `MX ${(r.data as { exchange: string }).exchange}` : Array.isArray(r.data) ? `"${r.data.join('')}"` : Buffer.isBuffer(r.data) ? typeName(r.type) : String(r.data))).join(', ') + (rrs.length > 4 ? ` … (+${rrs.length - 4})` : '');

export class DnsEngine {
  constructor(public zone: DnsZone, private forwarder: Forwarder | null) {}

  get forwarding(): boolean {
    return !!this.forwarder && this.zone.s.forward;
  }

  async handle(buf: Buffer, tcp: boolean): Promise<HandleResult> {
    let msg: DnsMessage;
    try {
      msg = parseMessage(buf);
    } catch {
      // Sin cabecera legible no se puede ni contestar con FORMERR.
      if (buf.length < 12) return { reply: null };
      const h = Buffer.from(buf.subarray(0, 12));
      h.writeUInt16BE(0x8000 | (buf.readUInt16BE(2) & 0x7900) | RCODE.FORMERR, 2);
      h.fill(0, 4);
      return { reply: h, source: 'failed' };
    }
    if (msg.flags & 0x8000) return { reply: null }; // es una respuesta, no una pregunta
    const rd = msg.flags & 0x0100;
    const ra = this.forwarding ? 0x0080 : 0;
    const maxSize = tcp ? undefined : msg.ednsSize ? Math.min(msg.ednsSize, EDNS_SIZE) : 512;
    const base = (rcode: number, aa: boolean, answers: DnsRR[] = []) => buildMessage({
      id: msg.id, flags: 0x8000 | (msg.flags & 0x7800) | (aa ? 0x0400 : 0) | rd | ra | rcode,
      questions: msg.questions, answers, edns: msg.ednsSize !== undefined, maxSize,
    });
    if (opcodeOf(msg.flags) !== 0) return { reply: base(RCODE.NOTIMP, false), source: 'failed' };
    if (msg.questions.length !== 1) return { reply: base(RCODE.FORMERR, false), source: 'failed' };
    const q = msg.questions[0];
    const qname = norm(q.name);
    const what = `${qname || '.'} ${typeName(q.type)}`;

    const local = q.cls === CLASS_IN || q.cls === 255 ? this.zone.lookup(qname) : undefined;
    if (local === undefined) {
      if (!this.forwarding) {
        return { reply: base(RCODE.REFUSED, false), source: 'failed', log: `${what} → REFUSED (no es local y el reenvío está desactivado)` };
      }
      const fw = await this.forward(buf, msg.id, tcp);
      if (!fw) return { reply: base(RCODE.SERVFAIL, false), source: 'failed', log: `${what} → SERVFAIL (ningún DNS superior respondió)` };
      return { reply: fw.reply, source: 'forward', log: `${what} → ${fw.summary} (reenviada a ${fw.via})` };
    }
    if (local === 'nx') return { reply: base(RCODE.NXDOMAIN, true), source: 'local', log: `${what} → NXDOMAIN (local)` };

    // Respuesta local, siguiendo los CNAME (también hacia fuera si hay reenvío).
    const answers: DnsRR[] = [];
    let rcode: number = RCODE.NOERROR;
    let aa = true;
    let via = '';
    let rrs: DnsRR[] = local;
    let cur = qname;
    for (let hop = 0; hop < 8; hop++) {
      const match = rrs.filter((r) => r.type === q.type || q.type === TYPE.ANY);
      if (match.length) {
        answers.push(...match);
        break;
      }
      const cname = rrs.find((r) => r.type === TYPE.CNAME);
      if (!cname) break;
      answers.push(cname);
      cur = cname.data as string;
      const next = this.zone.lookup(cur);
      if (next === 'nx') {
        rcode = RCODE.NXDOMAIN;
        break;
      }
      if (next === undefined) {
        if (!this.forwarding) break;
        const fw = await this.forwardQuestion(cur, q.type, tcp);
        aa = false;
        if (!fw) break;
        via = fw.via;
        rcode = rcodeOf(fw.msg.flags);
        answers.push(...fw.msg.answers);
        break;
      }
      rrs = next;
    }
    const tag = via ? `local + ${via}` : 'local';
    return {
      reply: base(rcode, aa, answers), source: 'local',
      log: `${what} → ${rcode ? RCODE_NAME[rcode] : answers.length ? summary(answers) : 'sin datos de ese tipo'} (${tag})`,
    };
  }

  private async forward(query: Buffer, id: number, tcp: boolean): Promise<{ reply: Buffer; via: string; summary: string } | null> {
    const out = Buffer.from(query);
    out.writeUInt16BE(randomInt(65536), 0);
    const r = await this.forwarder!(out, tcp);
    if (!r) return null;
    const reply = Buffer.from(r.reply);
    reply.writeUInt16BE(id, 0);
    // Para el cliente somos nosotros quienes ofrecen la recursión.
    reply.writeUInt16BE(reply.readUInt16BE(2) | 0x0080, 2);
    let text = '';
    try {
      const m = parseMessage(reply);
      text = rcodeOf(m.flags) ? RCODE_NAME[rcodeOf(m.flags)] || `RCODE ${rcodeOf(m.flags)}` : m.answers.length ? summary(m.answers) : 'sin datos';
      if (m.flags & 0x0200) text += ' (truncada)';
    } catch {
      text = 'respuesta';
    }
    return { reply, via: r.via, summary: text };
  }

  private async forwardQuestion(name: string, type: number, tcp: boolean): Promise<{ msg: DnsMessage; via: string } | null> {
    const id = randomInt(65536);
    const r = await this.forwarder!(buildQuery(name, type, id), tcp);
    if (!r) return null;
    try {
      const msg = parseMessage(r.reply);
      // Si viene truncada por UDP se repite por TCP para tener la respuesta completa.
      if (msg.flags & 0x0200 && !tcp) return this.forwardQuestion(name, type, true);
      return { msg, via: r.via };
    } catch {
      return null;
    }
  }
}

// ------------------------------------------------------------------ reenvío a DNS superiores

export interface Upstream {
  host: string;
  port: number;
}

export function parseUpstreams(text: string): Upstream[] {
  const out: Upstream[] = [];
  for (const raw of text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)) {
    let host = raw;
    let port = 53;
    const b = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
    if (b) {
      host = b[1];
      if (b[2]) port = Number(b[2]);
    } else if (/^[^:]+:\d+$/.test(raw)) {
      [host] = raw.split(':');
      port = Number(raw.split(':')[1]);
    }
    if (!isIP(host)) throw new Error(`«${raw}» no es un DNS válido: usa una IP (o IP:puerto).`);
    if (!(port > 0 && port < 65536)) throw new Error(`Puerto no válido en «${raw}».`);
    out.push({ host, port });
  }
  return out;
}

const showUpstream = (u: Upstream) => (u.port === 53 ? u.host : u.host.includes(':') ? `[${u.host}]:${u.port}` : `${u.host}:${u.port}`);

function sameQuestion(a: Buffer, b: Buffer): boolean {
  try {
    const qa = parseMessage(a).questions[0];
    const qb = parseMessage(b).questions[0];
    return !!qa && !!qb && norm(qa.name) === norm(qb.name) && qa.type === qb.type && qa.cls === qb.cls;
  } catch {
    return false;
  }
}

function askUdp(u: Upstream, query: Buffer, timeout: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    // Un socket nuevo por consulta: puerto de origen aleatorio (más difícil de falsificar).
    const sock: Socket = createSocket(u.host.includes(':') ? 'udp6' : 'udp4');
    const done = (r: Buffer | null) => {
      clearTimeout(timer);
      sock.close();
      resolve(r);
    };
    const timer = setTimeout(() => done(null), timeout);
    sock.on('error', () => done(null));
    sock.on('message', (m, rinfo) => {
      if (rinfo.port !== u.port || m.length < 12 || m.readUInt16BE(0) !== query.readUInt16BE(0) || !sameQuestion(m, query)) return;
      done(m);
    });
    sock.send(query, u.port, u.host, (e) => e && done(null));
  });
}

function askTcp(u: Upstream, query: Buffer, timeout: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const s = connect({ host: u.host, port: u.port });
    const done = (r: Buffer | null) => {
      clearTimeout(timer);
      s.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done(null), timeout);
    s.on('error', () => done(null));
    s.on('connect', () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(query.length);
      s.write(Buffer.concat([len, query]));
    });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d as Buffer]);
      if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const m = buf.subarray(2, 2 + buf.readUInt16BE(0));
        done(m.length >= 12 && m.readUInt16BE(0) === query.readUInt16BE(0) ? Buffer.from(m) : null);
      }
    });
    s.on('end', () => done(null));
  });
}

/** Prueba los DNS superiores en orden; el que responde pasa a ser el primero. */
export function makeForwarder(upstreams: Upstream[], timeout = FORWARD_TIMEOUT_MS): Forwarder {
  let order = [...upstreams];
  return async (query, tcp) => {
    for (const u of [...order]) {
      let r = tcp ? await askTcp(u, query, timeout) : await askUdp(u, query, timeout);
      if (!r) continue;
      if (r.length >= 12 && rcodeOf(r.readUInt16BE(2)) === RCODE.SERVFAIL && order.length > 1 && u !== order[order.length - 1]) {
        r = null;
        continue;
      }
      if (order[0] !== u) order = [u, ...order.filter((x) => x !== u)];
      return { reply: r, via: showUpstream(u) };
    }
    return null;
  };
}

/** Direcciones de este equipo, para no reenviarse las consultas a sí mismo. */
function localAddresses(): Set<string> {
  const out = new Set(['127.0.0.1', '::1', '0.0.0.0', '::']);
  for (const list of Object.values(networkInterfaces())) for (const a of list || []) out.add(a.address);
  return out;
}

// ------------------------------------------------------------------ servidor

export function dnsSettings(cfg: ServerConfig): DnsSettings {
  const domain = cfg.dnsDomain?.trim().replace(/^\.+|\.+$/g, '') || undefined;
  if (domain && !/^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(domain)) throw new Error(`«${domain}» no es un dominio válido.`);
  return {
    records: cfg.dnsRecords || [],
    domain,
    ttl: Math.max(0, Math.min(604800, Math.round(Number(cfg.dnsTtl ?? 300)))) || 0,
    forward: cfg.dnsForward !== false,
    dhcpNames: cfg.dnsDhcpNames !== false,
  };
}

export class DnsServer extends BuiltinServer {
  private udp: Socket | null = null;
  private tcp: Server | null = null;
  private conns = new Set<TcpSocket>();
  private engine: DnsEngine | null = null;
  private inflight = 0;
  private statusTimer: NodeJS.Timeout | null = null;
  stats: DnsStats = { queries: 0, local: 0, forwarded: 0, failed: 0 };
  /** Concesiones del DHCP integrado (lo pone el gestor de servidores). */
  leaseSource: () => DhcpLease[] = () => [];
  /** DNS del sistema (inyectable en las pruebas). */
  systemServers: () => string[] = getServers;

  boundPort(): number | undefined {
    try {
      return this.udp?.address().port;
    } catch {
      return undefined;
    }
  }

  details(): Partial<ServerStatus> {
    return this.running ? { dnsStats: { ...this.stats } } : {};
  }

  private upstreams(port: number): Upstream[] {
    let list: Upstream[];
    if (this.cfg.dnsUpstream?.trim()) list = parseUpstreams(this.cfg.dnsUpstream);
    else {
      list = [];
      for (const s of this.systemServers()) {
        try {
          list.push(...parseUpstreams(s));
        } catch {
          /* formato raro: se ignora */
        }
      }
    }
    // Evita reenviarse a sí mismo (p. ej. si el sistema usa este mismo servidor como DNS).
    const mine = localAddresses();
    const bind = this.cfg.bindHost;
    return list.filter((u) => !(u.port === port && (mine.has(u.host) || u.host.startsWith('127.')) && (bind === '0.0.0.0' || bind === '::' || bind === u.host || u.host.startsWith('127.') && bind.startsWith('127.'))));
  }

  async start(): Promise<void> {
    const settings = dnsSettings(this.cfg);
    const zone = new DnsZone(settings, () => this.leaseSource());
    const v6 = this.cfg.bindHost.includes(':');
    const udp = createSocket({ type: v6 ? 'udp6' : 'udp4', reuseAddr: false });
    await new Promise<void>((resolve, reject) => {
      udp.once('error', (e) => reject(new Error(friendlyListenError(e as NodeJS.ErrnoException, this.cfg.port))));
      udp.bind(this.cfg.port, this.cfg.bindHost, () => resolve());
    });
    const port = udp.address().port;
    const tcp = createServer((s) => this.onTcp(s));
    try {
      await new Promise<void>((resolve, reject) => {
        tcp.once('error', (e) => reject(new Error(friendlyListenError(e as NodeJS.ErrnoException, port))));
        tcp.listen(port, this.cfg.bindHost, () => resolve());
      });
    } catch (e) {
      udp.close();
      throw e;
    }
    let ups: Upstream[] = [];
    if (settings.forward) {
      try {
        ups = this.upstreams(port);
      } catch (e) {
        udp.close();
        tcp.close();
        throw e;
      }
    }
    this.udp = udp;
    this.tcp = tcp;
    udp.on('message', (m, r) => void this.onUdp(m, r));
    udp.on('error', (e) => this.log('error', e.message));
    tcp.on('error', (e) => this.log('error', e.message));
    this.engine = new DnsEngine(zone, ups.length ? makeForwarder(ups) : null);
    this.stats = { queries: 0, local: 0, forwarded: 0, failed: 0 };
    this.running = true;
    const fwd = !settings.forward ? 'sin reenvío' : ups.length ? `reenvía a ${ups.map(showUpstream).join(', ')}${this.cfg.dnsUpstream?.trim() ? '' : ' (DNS del sistema)'}` : 'reenvío sin DNS superior disponible';
    this.log('info', `DNS escuchando en ${this.cfg.bindHost}:${port} (UDP y TCP) · ${settings.records.length} registro(s)${settings.domain ? ` · dominio ${settings.domain}` : ''}${settings.dhcpNames ? ' · nombres del DHCP' : ''} · ${fwd}`);
    if (settings.forward && !ups.length) this.log('warn', 'No hay ningún DNS superior al que reenviar: sólo se responderán los nombres locales.');
    this.changed();
  }

  async stop(): Promise<void> {
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    await Promise.all([
      new Promise<void>((r) => (this.udp ? this.udp.close(() => r()) : r())),
      new Promise<void>((r) => (this.tcp ? this.tcp.close(() => r()) : r())),
    ]);
    this.udp = null;
    this.tcp = null;
    this.engine = null;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    this.running = false;
    this.log('info', 'DNS detenido');
    this.changed();
  }

  private async answer(msg: Buffer, tcp: boolean, from: string): Promise<Buffer | null> {
    const engine = this.engine;
    if (!engine) return null;
    if (this.inflight >= MAX_INFLIGHT) return null;
    this.inflight++;
    try {
      const r = await engine.handle(msg, tcp);
      if (!r.reply) return null;
      this.stats.queries++;
      if (r.source === 'local') this.stats.local++;
      else if (r.source === 'forward') this.stats.forwarded++;
      else this.stats.failed++;
      if (r.log && this.cfg.dnsLogQueries !== false) this.log(r.source === 'failed' ? 'warn' : 'info', `${from} ${r.log}`);
      // Los contadores se envían a la interfaz como mucho una vez por segundo.
      if (!this.statusTimer) this.statusTimer = setTimeout(() => {
        this.statusTimer = null;
        this.changed();
      }, 1000);
      return r.reply;
    } catch (e) {
      this.log('error', `Error al responder a ${from}: ${(e as Error).message}`);
      return null;
    } finally {
      this.inflight--;
    }
  }

  private async onUdp(msg: Buffer, rinfo: RemoteInfo): Promise<void> {
    const reply = await this.answer(msg, false, rinfo.address);
    if (reply && this.udp) this.udp.send(reply, rinfo.port, rinfo.address, (e) => e && this.log('error', `No se pudo responder a ${rinfo.address}: ${e.message}`));
  }

  private onTcp(s: TcpSocket): void {
    this.conns.add(s);
    let buf = Buffer.alloc(0);
    const from = (s.remoteAddress || '?').replace(/^::ffff:/, '');
    s.setTimeout(10_000, () => s.destroy());
    s.on('error', () => undefined);
    s.on('close', () => this.conns.delete(s));
    s.on('data', async (d) => {
      buf = Buffer.concat([buf, d as Buffer]);
      if (buf.length > 70_000) return s.destroy();
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const msg = buf.subarray(2, 2 + buf.readUInt16BE(0));
        buf = buf.subarray(2 + msg.length);
        const reply = await this.answer(Buffer.from(msg), true, from);
        if (!reply || s.destroyed) continue;
        const len = Buffer.alloc(2);
        len.writeUInt16BE(reply.length);
        s.write(Buffer.concat([len, reply]));
      }
    });
  }
}
