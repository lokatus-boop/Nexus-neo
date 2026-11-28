// Pruebas del mini-DNS: registros, formato de los mensajes, servidor UDP/TCP, reenvío y cliente real (dig).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { connect } from 'node:net';
import { parseDnsRecords, formatDnsRecords, isIPv6 } from '../src/shared/dns-records';
import { DnsServer, DnsZone, buildQuery, parseMessage, readName, rcodeOf, reverseName, parseUpstreams, dnsSettings, TYPE, RCODE } from '../src/main/servers/dns';
import type { DnsRecord, ServerConfig } from '../src/shared/types';

let hasDig = false;
try {
  execFileSync('dig', ['-v'], { stdio: 'ignore' });
  hasDig = true;
} catch {
  /* sin dig */
}

const RECORDS = `
# Laboratorio
router            192.168.50.1
nas    A          192.168.50.10
nas    AAAA       fd00::10
www    CNAME      nas
fuera  CNAME      web.superior.test.
*.dev  A          192.168.50.20 60
@      MX 10      correo
@      TXT        "v=spf1 -all"
192.168.50.30     impresora
`;

const cfg = (extra: Partial<ServerConfig> = {}): ServerConfig => ({
  id: 'dns', kind: 'dns', name: 'DNS', rootDir: '/tmp', port: 0, bindHost: '127.0.0.1', allowWrite: false,
  dnsDomain: 'lab', dnsForward: false, dnsUpstream: '', dnsTtl: 300, dnsDhcpNames: true, dnsLogQueries: true,
  dnsRecords: parseDnsRecords(RECORDS), ...extra,
});

const servers: DnsServer[] = [];
async function startServer(extra: Partial<ServerConfig> = {}): Promise<DnsServer> {
  const s = new DnsServer(cfg(extra));
  servers.push(s);
  await s.start();
  return s;
}
after(async () => {
  for (const s of servers) if (s.running) await s.stop();
});

function udpAsk(port: number, q: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = createSocket('udp4');
    const t = setTimeout(() => (s.close(), reject(new Error('sin respuesta UDP'))), 4000);
    s.on('message', (m) => (clearTimeout(t), s.close(), resolve(m)));
    s.send(q, port, '127.0.0.1');
  });
}

function tcpAsk(port: number, q: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    s.on('error', reject);
    s.on('connect', () => {
      const l = Buffer.alloc(2);
      l.writeUInt16BE(q.length);
      s.write(Buffer.concat([l, q]));
    });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d as Buffer]);
      if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        s.destroy();
        resolve(buf.subarray(2, 2 + buf.readUInt16BE(0)));
      }
    });
  });
}

function dig(port: number, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile('dig', [`@127.0.0.1`, '-p', String(port), '+time=3', '+tries=1', ...args], (e, out) => (e ? reject(e) : resolve(out))));
}

// ------------------------------------------------------------------ registros

test('registros: formatos admitidos y errores con número de línea', () => {
  const r = parseDnsRecords(RECORDS);
  assert.deepEqual(r.map((x) => `${x.name} ${x.type} ${x.value}`), [
    'router A 192.168.50.1', 'nas A 192.168.50.10', 'nas AAAA fd00::10', 'www CNAME nas', 'fuera CNAME web.superior.test.',
    '*.dev A 192.168.50.20', '@ MX correo', '@ TXT v=spf1 -all', 'impresora A 192.168.50.30',
  ]);
  assert.equal(r[5].ttl, 60);
  assert.equal(r[6].priority, 10);
  assert.deepEqual(parseDnsRecords(formatDnsRecords(r)), r, 'ida y vuelta por texto');
  assert.throws(() => parseDnsRecords('ok 10.0.0.1\nmal A 10.0.0'), /línea 2.*IPv4/);
  assert.throws(() => parseDnsRecords('x AAAA 10.0.0.1'), /IPv6/);
  assert.throws(() => parseDnsRecords('x MX correo'), /prioridad/);
  assert.throws(() => parseDnsRecords('a_b-. A 1.2.3.4 99 extra'), /no válido/);
  assert.throws(() => parseDnsRecords('x.*.y A 1.2.3.4'), /nombre válido/);
  for (const ip of ['::1', 'fd00::10', '2001:db8::1:0:0:1', '::ffff:192.0.2.1', '1:2:3:4:5:6:7:8']) assert.ok(isIPv6(ip), ip);
  for (const ip of ['1:2:3', '1::2::3', 'g::1', '1:2:3:4:5:6:7:8:9']) assert.ok(!isIPv6(ip), ip);
});

test('zona: nombres relativos, comodines, PTR automáticos y equipos del DHCP', () => {
  const z = new DnsZone(dnsSettings(cfg()), () => [
    { mac: 'aa', ip: '192.168.50.120', hostname: 'PC Juan', expires: Date.now() + 60_000 },
    { mac: 'bb', ip: '192.168.50.121', hostname: 'caducado', expires: Date.now() - 1 },
  ]);
  const a = (n: string) => { const r = z.lookup(n); return Array.isArray(r) ? r.map((x) => `${x.name} ${x.type} ${JSON.stringify(x.data)}`) : r; };
  assert.deepEqual(a('router.lab'), ['router.lab 1 "192.168.50.1"']);
  assert.deepEqual(a('ROUTER'), ['router 1 "192.168.50.1"'], 'una etiqueta sola se busca en el dominio, con el nombre preguntado');
  assert.deepEqual(a('api.dev.lab'), ['api.dev.lab 1 "192.168.50.20"']);
  assert.deepEqual(a('10.50.168.192.in-addr.arpa'), ['10.50.168.192.in-addr.arpa 12 "nas.lab"']);
  assert.equal(reverseName('fd00::10'), '0.1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.d.f.ip6.arpa');
  assert.deepEqual(a('pc-juan.lab'), ['pc-juan.lab 1 "192.168.50.120"']);
  assert.deepEqual(a('120.50.168.192.in-addr.arpa'), ['120.50.168.192.in-addr.arpa 12 "pc-juan.lab"']);
  assert.equal(a('caducado.lab'), 'nx');
  assert.equal(a('nada.lab'), 'nx');
  assert.deepEqual(a('dev.lab'), [], 'existe porque tiene nombres debajo');
  assert.equal(a('example.com'), undefined, 'lo que no es local se reenvía');
  assert.throws(() => new DnsZone(dnsSettings(cfg({ dnsRecords: parseDnsRecords('x CNAME y\nx A 1.2.3.4') }))), /CNAME/);
  assert.throws(() => dnsSettings(cfg({ dnsDomain: 'mal dominio' })), /dominio/);
  assert.deepEqual(parseUpstreams('1.1.1.1, 10.0.0.1:5353 [::1]:53'), [{ host: '1.1.1.1', port: 53 }, { host: '10.0.0.1', port: 5353 }, { host: '::1', port: 53 }]);
  assert.throws(() => parseUpstreams('dns.google'), /IP/);
});

test('formato: nombres comprimidos y punteros en bucle', () => {
  // «www» + puntero a «lab» en el desplazamiento 0.
  const b = Buffer.from([3, 0x6c, 0x61, 0x62, 0, 3, 0x77, 0x77, 0x77, 0xc0, 0]);
  assert.equal(readName(b, 5).name, 'www.lab');
  assert.equal(readName(b, 5).next, 11);
  assert.throws(() => readName(Buffer.from([0xc0, 0]), 0), /puntero/);
});

// ------------------------------------------------------------------ servidor

test('servidor: respuestas locales por UDP y TCP', async () => {
  const s = await startServer();
  const port = s.boundPort()!;
  const logs: string[] = [];
  s.on('log', (e) => logs.push(e.message));
  let m = parseMessage(await udpAsk(port, buildQuery('www.lab', TYPE.A, 4321)));
  assert.equal(m.id, 4321);
  assert.ok(m.flags & 0x0400, 'autoritativa');
  assert.deepEqual(m.answers.map((x) => [x.name, x.type, x.data]), [['www.lab', TYPE.CNAME, 'nas.lab'], ['nas.lab', TYPE.A, '192.168.50.10']]);
  m = parseMessage(await tcpAsk(port, buildQuery('nas.lab', TYPE.AAAA)));
  assert.deepEqual(m.answers.map((x) => x.data), ['fd00::10']);
  m = parseMessage(await udpAsk(port, buildQuery('router.lab', TYPE.AAAA)));
  assert.equal(rcodeOf(m.flags), RCODE.NOERROR);
  assert.equal(m.answers.length, 0, 'existe pero sin AAAA (NODATA)');
  m = parseMessage(await udpAsk(port, buildQuery('nada.lab', TYPE.A)));
  assert.equal(rcodeOf(m.flags), RCODE.NXDOMAIN);
  m = parseMessage(await udpAsk(port, buildQuery('example.com', TYPE.A)));
  assert.equal(rcodeOf(m.flags), RCODE.REFUSED, 'sin reenvío no responde lo que no es suyo');
  assert.equal(m.flags & 0x0080, 0, 'sin RA');
  await new Promise((r) => setTimeout(r, 1100));
  assert.deepEqual(s.details().dnsStats, { queries: 5, local: 4, forwarded: 0, failed: 1 });
  assert.ok(logs.some((l) => /www\.lab A → CNAME nas\.lab, 192\.168\.50\.10 \(local\)/.test(l)), logs.join('\n'));
});

test('servidor: respuestas grandes truncadas por UDP y completas por TCP', async () => {
  const big: DnsRecord[] = Array.from({ length: 12 }, (_, i) => ({ name: 'grande', type: 'TXT', value: `${i}-${'x'.repeat(90)}` }));
  const s = await startServer({ dnsRecords: big });
  const port = s.boundPort()!;
  const u = parseMessage(await udpAsk(port, buildQuery('grande.lab', TYPE.TXT)));
  assert.ok(u.flags & 0x0200, 'TC por UDP sin EDNS (512 bytes)');
  assert.equal(u.answers.length, 0);
  const t = parseMessage(await tcpAsk(port, buildQuery('grande.lab', TYPE.TXT)));
  assert.equal(t.answers.length, 12);
});

test('servidor: reenvío a un DNS superior y CNAME hacia fuera', async () => {
  const upstream = await startServer({ dnsDomain: 'superior.test', dnsRecords: parseDnsRecords('web 203.0.113.7\nweb AAAA 2001:db8::7') });
  const s = await startServer({ dnsForward: true, dnsUpstream: `127.0.0.1:${upstream.boundPort()}, 127.0.0.1:1` });
  const port = s.boundPort()!;
  let m = parseMessage(await udpAsk(port, buildQuery('web.superior.test', TYPE.A, 777)));
  assert.equal(m.id, 777, 'devuelve el id del cliente');
  assert.ok(m.flags & 0x0080, 'RA');
  assert.deepEqual(m.answers.map((x) => x.data), ['203.0.113.7']);
  m = parseMessage(await tcpAsk(port, buildQuery('web.superior.test', TYPE.AAAA)));
  assert.deepEqual(m.answers.map((x) => x.data), ['2001:db8::7']);
  m = parseMessage(await udpAsk(port, buildQuery('fuera.lab', TYPE.A)));
  assert.deepEqual(m.answers.map((x) => [x.name, x.data]), [['fuera.lab', 'web.superior.test'], ['web.superior.test', '203.0.113.7']]);
  m = parseMessage(await udpAsk(port, buildQuery('nada.superior.test', TYPE.A)));
  assert.equal(rcodeOf(m.flags), RCODE.NXDOMAIN, 'el NXDOMAIN del superior llega tal cual');
  // Un superior que no responde: SERVFAIL tras el tiempo de espera.
  const dead = await startServer({ dnsForward: true, dnsUpstream: '127.0.0.1:1' });
  m = parseMessage(await udpAsk(dead.boundPort()!, buildQuery('example.com', TYPE.A)));
  assert.equal(rcodeOf(m.flags), RCODE.SERVFAIL);
});

test('servidor: no se reenvía a sí mismo', async () => {
  const s = new DnsServer(cfg({ dnsForward: true, port: 0 }));
  servers.push(s);
  s.systemServers = () => ['127.0.0.1'];
  // Se arranca en un puerto libre y se finge que el sistema usa ese mismo puerto.
  await s.start();
  const port = s.boundPort()!;
  await s.stop();
  const again = new DnsServer(cfg({ dnsForward: true, port }));
  servers.push(again);
  again.systemServers = () => [`127.0.0.1:${port}`];
  const logs: string[] = [];
  again.on('log', (e) => logs.push(e.message));
  await again.start();
  assert.ok(logs.some((l) => /sin DNS superior disponible/.test(l)), logs.join('\n'));
});

test('cliente real: dig contra el mini-DNS', { skip: !hasDig && 'dig no está instalado' }, async () => {
  const upstream = await startServer({ dnsDomain: 'superior.test', dnsRecords: parseDnsRecords('web 203.0.113.7') });
  const s = await startServer({ dnsForward: true, dnsUpstream: `127.0.0.1:${upstream.boundPort()}` });
  const port = s.boundPort()!;
  const short = async (...a: string[]) => (await dig(port, '+short', ...a)).trim().split('\n').filter(Boolean);
  assert.deepEqual(await short('router.lab'), ['192.168.50.1']);
  assert.deepEqual(await short('www.lab'), ['nas.lab.', '192.168.50.10']);
  assert.deepEqual(await short('nas.lab', 'AAAA'), ['fd00::10']);
  assert.deepEqual(await short('lab', 'MX'), ['10 correo.lab.']);
  assert.deepEqual(await short('lab', 'TXT'), ['"v=spf1 -all"']);
  assert.deepEqual(await short('cualquier.dev.lab'), ['192.168.50.20']);
  assert.deepEqual(await short('-x', '192.168.50.30'), ['impresora.lab.']);
  assert.deepEqual(await short('-x', 'fd00::10'), ['nas.lab.']);
  assert.deepEqual(await short('+tcp', 'impresora.lab'), ['192.168.50.30']);
  assert.deepEqual(await short('fuera.lab'), ['web.superior.test.', '203.0.113.7']);
  assert.deepEqual(await short('web.superior.test'), ['203.0.113.7']);
  assert.match(await dig(port, 'nada.lab'), /status: NXDOMAIN/);
  assert.match(await dig(port, 'router.lab'), /flags: qr aa rd ra;/);
});
