// Importadores de sesiones desde otros formatos (función pura, probada en test/).
import { randomUUID } from 'node:crypto';
import type { SessionConfig, TunnelType } from '../shared/types';

/**
 * Importa entradas de un archivo ~/.ssh/config.
 * Soporta Host, HostName, User, Port, IdentityFile, ProxyJump (primer salto,
 * resuelto contra otros Host del mismo archivo), ForwardX11 y LocalForward/RemoteForward/DynamicForward.
 */
export function parseSshConfig(text: string, folder = 'Importadas/ssh_config'): SessionConfig[] {
  const blocks: { alias: string; opts: [string, string][] }[] = [];
  let current: { alias: string; opts: [string, string][] } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = /^(\S+)\s*(?:=\s*|\s+)(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"(.*)"$/, '$1');
    if (key === 'host') {
      current = null;
      // Ignora patrones con comodines.
      for (const alias of value.split(/\s+/)) {
        if (/[*?!]/.test(alias)) continue;
        current = { alias, opts: [] };
        blocks.push(current);
        break;
      }
    } else if (key === 'match') {
      current = null;
    } else if (current) {
      current.opts.push([key, value]);
    }
  }

  const byAlias = new Map<string, SessionConfig>();
  const jumps: [SessionConfig, string][] = [];
  for (const b of blocks) {
    const s: SessionConfig = { id: randomUUID(), name: b.alias, folder, kind: 'ssh', host: b.alias, port: 22, auth: 'password', tunnels: [] };
    for (const [k, v] of b.opts) {
      if (k === 'hostname') s.host = v;
      else if (k === 'user') s.username = v;
      else if (k === 'port') s.port = Number(v) || 22;
      else if (k === 'identityfile') {
        s.auth = 'key';
        s.keyPath = v;
      } else if (k === 'proxyjump') jumps.push([s, v.split(',')[0].replace(/^.*@/, '').replace(/:\d+$/, '')]);
      else if (k === 'forwardx11') s.x11 = /^yes$/i.test(v);
      else if (k === 'localforward' || k === 'remoteforward') {
        const [bind, dest] = v.split(/\s+/);
        const [bh, bp] = bind.includes(':') ? bind.split(':') : ['127.0.0.1', bind];
        const [dh, dp] = (dest || '').split(':');
        s.tunnels!.push({
          id: randomUUID(),
          name: '',
          type: k === 'localforward' ? 'local' : 'remote',
          bindHost: bh,
          bindPort: Number(bp),
          destHost: dh,
          destPort: Number(dp),
          autoStart: true,
        });
      } else if (k === 'dynamicforward') {
        const [bh, bp] = v.includes(':') ? v.split(':') : ['127.0.0.1', v];
        s.tunnels!.push({ id: randomUUID(), name: '', type: 'dynamic', bindHost: bh, bindPort: Number(bp), destHost: '', destPort: 0, autoStart: true });
      }
    }
    byAlias.set(b.alias, s);
  }
  for (const [s, alias] of jumps) {
    const j = byAlias.get(alias);
    if (j) s.jumpSessionId = j.id;
  }
  return [...byAlias.values()];
}

/** Importa el formato de exportación propio de Nexus Neo. */
export function parseNexusExport(text: string): SessionConfig[] {
  const data = JSON.parse(text) as { format?: string; sessions?: SessionConfig[] };
  if (data.format !== 'nexus-neo-sessions' || !Array.isArray(data.sessions)) {
    throw new Error('El archivo no es una exportación de Nexus Neo.');
  }
  // Reasigna ids conservando referencias de salto.
  const map = new Map<string, string>();
  for (const s of data.sessions) map.set(s.id, randomUUID());
  return data.sessions.map((s) => ({
    ...s,
    id: map.get(s.id)!,
    jumpSessionId: s.jumpSessionId ? map.get(s.jumpSessionId) : undefined,
  }));
}

export function buildNexusExport(sessions: SessionConfig[]): string {
  return JSON.stringify({ format: 'nexus-neo-sessions', version: 1, exportedAt: new Date().toISOString(), sessions }, null, 2);
}

// ---------------------------------------------------------------------------
// MobaXterm (MobaXterm.ini, exportaciones .mxtsessions/.moba)
//
// Formato no oficial, verificado contra el write-up comunitario del formato
// .mxtsessions y varios importadores de referencia:
// - Las carpetas son secciones [Bookmarks] / [Bookmarks_N]: SubRep= nombra la
//   carpeta (niveles separados por «\») e ImgNum= es su icono (se ignora).
// - Cada sesión es una línea `nombre=#icon#tipo%campo1%campo2%…`: el tipo es el
//   primer campo (0 SSH, 1 Telnet, 4 RDP, 5 VNC, 7 SFTP, 8 serie, 12 Mosh…);
//   los demás tipos se omiten.
// - Campos SSH útiles: 1 host, 2 puerto, 3 usuario (vacío o «<default>» = login
//   por defecto), 5 X11 («-1» activado), 8/9/10 gateways (hosts|puertos|usuarios),
//   14 clave privada, 19-21 proxy (no se traduce).
// - SFTP (7) tiene layout propio: 9 = clave privada; el campo 14 es la contraseña
//   del proxy en claro, que jamás se lee ni se importa.
// - VNC (5) no guarda usuario: 3 = auto-escala, 4 = solo lectura, 5-8 gateway SSH.
// - Serie (8): dispositivo en 8 (alternativas: 1 y el nombre), velocidad en 2.
// - Los valores escapan algunos caracteres: __PTVIRG__ «;», __DBLQUO__ «"»,
//   __PIPE__ «|», __PERCENT__ «%», __DIEZE__ «#»; la letra de unidad «C» se
//   guarda como _CurrentDrive_ (p. ej. `_CurrentDrive_:\claves` = `C:\claves`).
// - Los túneles viven en [PortForwarding], una línea por túnel:
//   `nombre=Local|Remote|Dynamic;usuario@servidor:puerto;destino:puerto;puertoDeEscucha;…;clave;dirección;proxy;…`
//   Las contraseñas nunca se importan (MobaXterm las guarda cifradas por su
//   cuenta en [Passwords]/[Credentials], que este parser no lee).

/**
 * True si el contenido parece cifrado o binario en vez de un INI de texto.
 * MobaXterm (≥ 25.2) puede exportar el .mobaconf cifrado con contraseña; ese
 * contenido es indistinguible de datos aleatorios y no se puede parsear. Un
 * INI real es texto casi entero imprimible (con acentos CP1252/UTF-8 válidos),
 * así que bastan los caracteres de control y los bytes indefinidos en CP1252
 * para distinguirlo: en datos aleatorios superan el ~15 %.
 */
export function looksEncrypted(buf: Uint8Array): boolean {
  if (buf.length < 64) return false; // demasiado poco para fiarse
  let suspect = 0;
  for (const b of buf) {
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue; // \t \n \r
    if (b < 0x20 || b === 0x7f) suspect++; // controles
    else if (b >= 0x80 && b <= 0x9f && (b === 0x81 || b === 0x8d || b === 0x8f || b === 0x90 || b === 0x9d)) suspect++; // CP1252 no definido
  }
  return suspect / buf.length > 0.1;
}

/** Tipos de sesión de MobaXterm que tienen equivalente en Nexus Neo. */
const MOBA_KINDS: Record<number, { kind: SessionConfig['kind']; port: number }> = {
  0: { kind: 'ssh', port: 22 },
  1: { kind: 'telnet', port: 23 },
  4: { kind: 'rdp', port: 3389 },
  5: { kind: 'vnc', port: 5900 },
  7: { kind: 'ssh', port: 22 }, // SFTP suelto = SSH con el panel SFTP abierto
  12: { kind: 'mosh', port: 22 },
};

const MOBA_UNESCAPE: [string, string][] = [
  ['__PTVIRG__', ';'],
  ['__DBLQUO__', '"'],
  ['__PIPE__', '|'],
  ['__PERCENT__', '%'],
  ['__DIEZE__', '#'],
  ['_CurrentDrive_', 'C'],
];

function mobaUnescape(value: string): string {
  let out = value;
  for (const [token, ch] of MOBA_UNESCAPE) out = out.split(token).join(ch);
  return out;
}

/** Endpoint «host:puerto»; admite IPv6 entre corchetes. */
function mobaEndpoint(spec: string): { host: string; port: number } | null {
  const m = /^(?:\[([^\]]+)\]|([^:\[\]]+)):(\d{1,5})$/.exec(spec.trim());
  if (!m) return null;
  const port = Number(m[3]);
  return port >= 1 && port <= 65535 ? { host: m[1] ?? m[2], port } : null;
}

/** «usuario@host:puerto» (el usuario puede faltar). */
function mobaSshSpec(spec: string): { user: string; host: string; port: number } | null {
  const s = spec.trim();
  const at = s.indexOf('@');
  const ep = mobaEndpoint(at >= 0 ? s.slice(at + 1) : s);
  return ep ? { user: at >= 0 ? s.slice(0, at) : '', ...ep } : null;
}

/** Túnel de [PortForwarding] antes de emparejarlo con una sesión importada. */
export interface MobaTunnelDraft {
  name: string;
  type: TunnelType;
  sshUser: string;
  sshHost: string;
  sshPort: number;
  bindHost: string;
  bindPort: number;
  destHost: string;
  destPort: number;
}

export interface MobaImportResult {
  sessions: SessionConfig[];
  /** Sesiones omitidas por tipo no admitido (Rsh, XDMCP, FTP, explorador…). */
  skipped: number;
  /** Túneles cuyo servidor SSH no coincide con ninguna sesión importada. */
  unmatchedTunnels: MobaTunnelDraft[];
  warnings: string[];
}

/**
 * Importa un MobaXterm.ini (o una exportación .mxtsessions/.moba): sesiones de
 * las secciones [Bookmarks] y túneles de [PortForwarding]. Cada túnel se
 * adjunta a la sesión SSH importada cuyo host y puerto coincidan con su
 * servidor; los que no encuentran sesión se devuelven en `unmatchedTunnels`.
 */
export function parseMobaXterm(text: string, folder = 'Importadas/MobaXterm'): MobaImportResult {
  const sessions: SessionConfig[] = [];
  const tunnels: MobaTunnelDraft[] = [];
  const warnings: string[] = [];
  const gateways: { s: SessionConfig; hosts: string[]; ports: string[] }[] = [];
  let skipped = 0;
  let section = '';
  let curFolder = folder;
  let sawBookmarks = false;
  let sawTunnels = false;

  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[([^\]]*)\]$/.exec(line);
    if (sec) {
      section = sec[1].trim();
      if (/^bookmarks(?:_\d+)?$/i.test(section)) {
        sawBookmarks = true;
        curFolder = folder;
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();

    if (/^bookmarks(?:_\d+)?$/i.test(section)) {
      if (/^subrep$/i.test(key)) {
        curFolder = [folder, ...value.split(/[\\/]+/).filter(Boolean)].join('/');
        continue;
      }
      if (/^imgnum$/i.test(key)) continue;
      if (!value.startsWith('#')) continue; // No es una línea de sesión.
      const parts = value.split('#');
      if (parts.length < 3 || !/^\d+$/.test(parts[1].trim())) continue;
      const fields = parts[2].split('%').map((f) => mobaUnescape(f.trim()));
      const name = mobaUnescape(key);
      const type = Number(fields[0]);
      const base = { id: randomUUID(), name, folder: curFolder };
      if (!name || !Number.isInteger(type)) {
        skipped++;
        continue;
      }
      if (type === 8) {
        // Serie: el dispositivo está en el campo 8 (alternativas: el 1 y el nombre);
        // la velocidad está en el campo 2.
        const device = [fields[8], fields[1], name]
          .map((d) => (d ?? '').split(/\s+/)[0] ?? '')
          .find((d) => /^COM\d+$/i.test(d) || d.startsWith('/dev/'));
        if (!device) {
          skipped++;
          continue;
        }
        const serial: SessionConfig = { ...base, kind: 'serial', serialPath: device };
        const code = fields[2] ?? '';
        let baud = Number(code);
        if (!(baud > 0) && code.length === 7 && code.startsWith('1')) baud = Number(code.slice(1));
        if (Number.isFinite(baud) && baud >= 50 && baud <= 4000000) serial.baudRate = baud;
        sessions.push(serial);
        continue;
      }
      const meta = MOBA_KINDS[type];
      const host = fields[1] ?? '';
      if (!meta || !host) {
        skipped++;
        continue;
      }
      const port = Number(fields[2]);
      const s: SessionConfig = { ...base, kind: meta.kind, host, port: port > 0 ? port : meta.port, auth: 'password', tunnels: [] };
      const rawUser = fields[3] ?? '';
      // Vacío o «<default>»: MobaXterm usa su login por defecto, que no se exporta.
      const user = rawUser && rawUser.toLowerCase() !== '<default>' ? rawUser : '';
      if (type === 0) {
        if (user) s.username = user;
        if (fields[5] === '-1') s.x11 = true;
        if (fields[14]) {
          s.auth = 'key';
          s.keyPath = fields[14];
        }
        if (fields[8]) gateways.push({ s, hosts: fields[8].split('|'), ports: (fields[9] ?? '').split('|') });
      } else if (type === 7) {
        // SFTP: clave privada en el campo 9; el campo 14 es la contraseña del
        // proxy en claro y jamás se lee. Sin X11 ni gateways.
        if (user) s.username = user;
        if (fields[9]) {
          s.auth = 'key';
          s.keyPath = fields[9];
        }
        s.autoSftp = true;
      } else if (type === 1) {
        if (user) s.username = user;
      } else if (type === 4) {
        // RDP: «DOMINIO\usuario» se separa en dominio y usuario.
        if (user.includes('\\')) {
          const i = user.lastIndexOf('\\');
          s.rdpDomain = user.slice(0, i) || undefined;
          s.username = user.slice(i + 1) || undefined;
        } else if (user) {
          s.username = user;
        }
        if (fields[13]) warnings.push(`La sesión RDP «${name}» usaba un gateway SSH que Nexus Neo no traduce; se importará como conexión directa.`);
      } else if (type === 5) {
        // VNC: sin usuario; campo 3 = auto-escala (se ignora), 4 = solo lectura.
        if (fields[4] === '-1') s.vncViewOnly = true;
        if (fields[5]) warnings.push(`La sesión VNC «${name}» usaba un gateway SSH que Nexus Neo no traduce; se importará como conexión directa.`);
      }
      sessions.push(s);
      continue;
    }

    if (/^portforwarding$/i.test(section)) {
      sawTunnels = true;
      // La clave suele llevar un prefijo numérico («0007.Nombre»).
      const named = mobaUnescape(key);
      const name = (/^\d+\.(.+)$/.exec(named) ?? [, named])[1];
      const f = value.split(';').map((x) => x.trim());
      if (f.length < 4) {
        warnings.push(`Túnel «${name}»: entrada no válida de MobaXterm.`);
        continue;
      }
      const mode = f[0].toLowerCase();
      if (mode !== 'local' && mode !== 'remote' && mode !== 'dynamic') {
        warnings.push(`Túnel «${name}»: tipo «${f[0]}» no admitido.`);
        continue;
      }
      const ssh = mobaSshSpec(f[1]);
      if (!ssh) {
        warnings.push(`Túnel «${name}»: servidor SSH no válido («${f[1]}»).`);
        continue;
      }
      const bindPort = Number(f[3]);
      if (!(bindPort >= 1 && bindPort <= 65535)) {
        warnings.push(`Túnel «${name}»: puerto de escucha no válido («${f[3]}»).`);
        continue;
      }
      let destHost = '';
      let destPort = 0;
      if (mode !== 'dynamic') {
        const ep = mobaEndpoint(f[2]);
        if (!ep) {
          warnings.push(`Túnel «${name}»: destino no válido («${f[2]}»).`);
          continue;
        }
        destHost = ep.host;
        destPort = ep.port;
      }
      const proxy = f[7] ?? '';
      if (proxy && !/^no proxy selected$/i.test(proxy)) {
        warnings.push(`Túnel «${name}»: usaba un proxy (${proxy}) que Nexus Neo no admite; se importa como conexión directa.`);
      }
      const keyFile = f[5] ?? '';
      if (keyFile && !/^no ssh key selected$/i.test(keyFile)) {
        warnings.push(`Túnel «${name}»: la clave «${keyFile}» no se importa; se usará la autenticación de la sesión.`);
      }
      tunnels.push({ name, type: mode as TunnelType, sshUser: ssh.user, sshHost: ssh.host, sshPort: ssh.port, bindHost: f[6] || '127.0.0.1', bindPort, destHost, destPort });
    }
  }

  if (!sawBookmarks && !sawTunnels) {
    throw new Error('El archivo no parece una configuración de MobaXterm (faltan las secciones [Bookmarks] y [PortForwarding]).');
  }

  // Resuelve los gateways (ProxyJump) contra las sesiones importadas.
  for (const g of gateways) {
    g.hosts.some((h, i) => {
      const host = h.trim().toLowerCase();
      if (!host) return false;
      const port = Number(g.ports[i]);
      const target = sessions.find((o) => o !== g.s && o.kind === 'ssh' && (o.host ?? '').toLowerCase() === host && (!port || o.port === port));
      if (target) {
        g.s.jumpSessionId = target.id;
        return true;
      }
      return false;
    });
  }

  // Adjunta cada túnel a la sesión SSH importada con el mismo servidor.
  const unmatchedTunnels: MobaTunnelDraft[] = [];
  for (const t of tunnels) {
    const candidates = sessions.filter((s) => s.kind === 'ssh' && (s.host ?? '').toLowerCase() === t.sshHost.toLowerCase() && s.port === t.sshPort);
    const target = candidates.find((s) => s.username === t.sshUser) ?? candidates[0];
    if (!target) {
      unmatchedTunnels.push(t);
      continue;
    }
    target.tunnels!.push({ id: randomUUID(), name: t.name, type: t.type, bindHost: t.bindHost, bindPort: t.bindPort, destHost: t.destHost, destPort: t.destPort, autoStart: false });
  }

  return { sessions, skipped, unmatchedTunnels, warnings };
}
