import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, AddressInfo, Socket } from 'node:net';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server, Connection } from 'ssh2';
import { generateKeyPairChecked } from '../src/main/keys';
import { connectLocalX, parseDisplay, parseXauthority, pickCookie, resolveLocalDisplay, resolveServerExe, rewriteSetup, setupLocalXServer, stopLocalXServer } from '../src/main/x11';
import { SshConnection, SshDeps } from '../src/main/protocols/ssh';
import { extractTar } from '../src/main/xc-pack';
// @ts-expect-error: script .mjs sin tipos (lo usa fetch-vcxsrv.mjs para generar xc.tar.gz)
import { packDir } from '../scripts/tar-pack.mjs';
import type { SessionConfig } from '../src/shared/types';

function xauthEntry(family: number, address: Buffer, number: string, name: string, data: Buffer): Buffer {
  const f = (b: Buffer) => {
    const l = Buffer.alloc(2);
    l.writeUInt16BE(b.length);
    return Buffer.concat([l, b]);
  };
  const fam = Buffer.alloc(2);
  fam.writeUInt16BE(family);
  return Buffer.concat([fam, f(address), f(Buffer.from(number)), f(Buffer.from(name)), f(data)]);
}

/** Mensaje inicial de un cliente X (orden de bytes «l», little endian). */
function setupMsg(proto: string, cookie: Buffer, extra = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(12);
  head[0] = 0x6c;
  head.writeUInt16LE(11, 2);
  head.writeUInt16LE(proto.length, 6);
  head.writeUInt16LE(cookie.length, 8);
  const pad = (n: number) => Buffer.alloc((4 - (n % 4)) % 4);
  return Buffer.concat([head, Buffer.from(proto), pad(proto.length), cookie, pad(cookie.length), extra]);
}

test('X11: interpreta DISPLAY en Linux y Windows', () => {
  assert.deepEqual(parseDisplay('localhost:10.0', 'linux'), { host: 'localhost', port: 6010, number: 10, screen: 0 });
  assert.deepEqual(parseDisplay(':1', 'linux'), { path: '/tmp/.X11-unix/X1', number: 1, screen: 0 });
  assert.deepEqual(parseDisplay(':0.1', 'win32'), { host: '127.0.0.1', port: 6000, number: 0, screen: 1 });
  assert.deepEqual(parseDisplay(undefined, 'win32'), { host: 'localhost', port: 6000, number: 0, screen: 0 });
  assert.deepEqual(parseDisplay('/private/tmp/xquartz:0', 'darwin'), { path: '/private/tmp/xquartz:0', number: 0, screen: 0 });
});

test('X11: elige el DISPLAY local (sesión, entorno o socket detectado)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-x11-'));
  writeFileSync(join(dir, 'X1'), '');
  writeFileSync(join(dir, 'X0-lock'), '');
  assert.deepEqual(resolveLocalDisplay(':5', { DISPLAY: ':0' }, 'linux', dir), { display: ':5', source: 'sesion' });
  assert.deepEqual(resolveLocalDisplay(undefined, { DISPLAY: ':0' }, 'linux', dir), { display: ':0', source: 'entorno' });
  assert.deepEqual(resolveLocalDisplay('', {}, 'linux', dir), { display: ':1', source: 'detectado' });
  assert.deepEqual(resolveLocalDisplay('', {}, 'linux', join(dir, 'no')), { display: ':0', source: 'predeterminado' });
  assert.deepEqual(resolveLocalDisplay('', {}, 'win32', dir), { display: 'localhost:0.0', source: 'predeterminado' });
});

test('X11: lee Xauthority y elige la cookie de la pantalla', () => {
  const c0 = Buffer.alloc(16, 0xaa);
  const c1 = Buffer.alloc(16, 0xbb);
  const wild = Buffer.alloc(16, 0xcc);
  const file = Buffer.concat([
    xauthEntry(256, Buffer.from('equipo'), '0', 'MIT-MAGIC-COOKIE-1', c0),
    xauthEntry(256, Buffer.from('equipo'), '1', 'MIT-MAGIC-COOKIE-1', c1),
    xauthEntry(65535, Buffer.alloc(0), '2', 'MIT-MAGIC-COOKIE-1', wild),
  ]);
  const entries = parseXauthority(file);
  assert.equal(entries.length, 3);
  assert.deepEqual(pickCookie(entries, parseDisplay(':1', 'linux'), 'equipo')?.cookie, c1);
  assert.deepEqual(pickCookie(entries, parseDisplay('localhost:0', 'linux'), 'equipo')?.cookie, c0);
  assert.deepEqual(pickCookie(entries, parseDisplay(':2', 'linux'), 'equipo')?.cookie, wild);
  // Con otro nombre de equipo se acepta la entrada local de la misma pantalla.
  assert.deepEqual(pickCookie(entries, parseDisplay(':0', 'linux'), 'otro')?.cookie, c0);
  assert.equal(pickCookie(entries, parseDisplay(':7', 'linux'), 'equipo'), null);
});

test('X11: sustituye la cookie falsa por la real', () => {
  const fake = { protocol: 'MIT-MAGIC-COOKIE-1', cookie: Buffer.alloc(16, 1) };
  const real = { protocol: 'MIT-MAGIC-COOKIE-1', cookie: Buffer.alloc(16, 2) };
  const msg = setupMsg(fake.protocol, fake.cookie, Buffer.from('resto'));
  assert.equal(rewriteSetup(msg.subarray(0, 20), fake, real), null);
  assert.deepEqual(rewriteSetup(msg, fake, real), setupMsg(real.protocol, real.cookie, Buffer.from('resto')));
  assert.deepEqual(rewriteSetup(msg, fake, null), setupMsg('', Buffer.alloc(0), Buffer.from('resto')));
  assert.throws(() => rewriteSetup(setupMsg(fake.protocol, Buffer.alloc(16, 9)), fake, real), /autenticación distinta/);
});

/** Servidor SSH mínimo que acepta (o no) x11-req y, al escribir «xapp», abre un canal X11. */
async function x11Server(acceptX11: boolean) {
  const hostKey = generateKeyPairChecked('ed25519');
  let req: { protocol: string; cookie: string; screen: number } | null = null;
  const server = new Server({ hostKeys: [hostKey.private] }, (client: Connection) => {
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'x' ? ctx.accept() : ctx.reject(['password'])));
    client.on('error', () => undefined);
    client.on('session', (acceptSession) => {
      const session = acceptSession();
      session.on('pty', (accept) => accept?.());
      session.on('x11', (accept, reject, info) => {
        if (!acceptX11) return reject?.();
        // ssh2 entrega la cookie como texto hexadecimal (en un Buffer).
        req = { protocol: String(info.protocol), cookie: String(info.cookie), screen: info.screen };
        accept?.();
      });
      session.on('shell', (accept) => {
        const ch = accept();
        ch.write(`listo display=${req ? 'localhost:10.' + req.screen : '(vacío)'}\r\n`);
        ch.on('data', (d: Buffer) => {
          if (!d.toString().includes('xapp') || !req) return;
          client.x11('127.0.0.1', 50000, (err, xch) => {
            if (err) return ch.write('x11:error\r\n');
            xch.write(setupMsg(req!.protocol, Buffer.from(req!.cookie, 'hex')));
            xch.once('data', (r: Buffer) => ch.write(`x11:${r.toString()}\r\n`));
          });
        });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as AddressInfo).port, server, req: () => req };
}

/** Servidor X falso: responde «ok» si la cookie recibida es la esperada. */
async function fakeXServer(expected: Buffer | null) {
  const got: Buffer[] = [];
  const srv = createServer((s: Socket) => {
    s.once('data', (d: Buffer) => {
      got.push(d);
      const dataLen = d.readUInt16LE(8);
      const nameLen = d.readUInt16LE(6);
      const start = 12 + nameLen + ((4 - (nameLen % 4)) % 4);
      const cookie = d.subarray(start, start + dataLen);
      s.write(expected ? (cookie.equals(expected) ? 'ok' : 'mal') : dataLen === 0 ? 'ok' : 'mal');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { srv, display: `127.0.0.1:${(srv.address() as AddressInfo).port - 6000}`, got };
}

function deps(): SshDeps {
  return {
    prompter: { hostKey: async () => true, auth: async () => ['x'] },
    knownHosts: { get: () => undefined, set: async () => undefined },
    secretFor: () => ({ password: 'x' }),
    sessionById: () => undefined,
    onTunnelsChanged: () => undefined,
  };
}

function waitFor(conn: SshConnection, text: string, ms = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`timeout esperando "${text}": ${JSON.stringify(buf)}`)), ms);
    const on = (d: string) => {
      buf += d;
      if (buf.includes(text)) {
        clearTimeout(t);
        conn.off('data', on);
        resolve(buf);
      }
    };
    conn.on('data', on);
  });
}

test('X11: reenvío activado por defecto, con cookie falsa hacia el servidor y la real en local', async () => {
  const real = Buffer.alloc(16, 0x5a);
  const x = await fakeXServer(real);
  const home = mkdtempSync(join(tmpdir(), 'nexus-xauth-'));
  mkdirSync(home, { recursive: true });
  const num = String((x.srv.address() as AddressInfo).port - 6000);
  writeFileSync(join(home, 'xauth'), xauthEntry(0, Buffer.from([127, 0, 0, 1]), num, 'MIT-MAGIC-COOKIE-1', real));
  const prev = process.env.XAUTHORITY;
  process.env.XAUTHORITY = join(home, 'xauth');
  const s = await x11Server(true);
  const cfg: SessionConfig = { id: 'x', name: 'x', folder: '', kind: 'ssh', host: '127.0.0.1', port: s.port, username: 'u', auth: 'password', x11Display: x.display };
  const c = new SshConnection(cfg, deps(), 'cx');
  try {
    const ready = waitFor(c, 'listo display=localhost:10.0');
    await c.open(80, 24);
    await ready;
    assert.ok(s.req(), 'el cliente pidió x11-req');
    assert.notEqual(s.req()!.cookie, real.toString('hex'), 'la cookie real no sale del equipo');
    const ok = waitFor(c, 'x11:ok');
    c.write('xapp\r');
    await ok;
  } finally {
    c.close();
    s.server.close();
    x.srv.close();
    if (prev === undefined) delete process.env.XAUTHORITY;
    else process.env.XAUTHORITY = prev;
  }
});

test('X11: sin cookie local se envía la conexión sin autenticación', async () => {
  const x = await fakeXServer(null);
  const prev = process.env.XAUTHORITY;
  process.env.XAUTHORITY = join(tmpdir(), 'nexus-no-existe-xauth');
  const prevHome = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), 'nexus-home-'));
  const s = await x11Server(true);
  const c = new SshConnection({ id: 'x', name: 'x', folder: '', kind: 'ssh', host: '127.0.0.1', port: s.port, username: 'u', auth: 'password', x11Display: x.display }, deps(), 'cy');
  try {
    const ready = waitFor(c, 'listo');
    await c.open(80, 24);
    await ready;
    const ok = waitFor(c, 'x11:ok');
    c.write('xapp\r');
    await ok;
  } finally {
    c.close();
    s.server.close();
    x.srv.close();
    if (prev === undefined) delete process.env.XAUTHORITY;
    else process.env.XAUTHORITY = prev;
    process.env.HOME = prevHome;
  }
});

test('X11: si el servidor rechaza el reenvío, el shell se abre igualmente con un aviso', async () => {
  const s = await x11Server(false);
  const c = new SshConnection({ id: 'x', name: 'x', folder: '', kind: 'ssh', host: '127.0.0.1', port: s.port, username: 'u', auth: 'password' }, deps(), 'cz');
  try {
    const out = waitFor(c, 'listo display=(vacío)');
    await c.open(80, 24);
    assert.match(await out, /X11Forwarding yes/);
  } finally {
    c.close();
    s.server.close();
  }
});

test('X11: avisa en el terminal si no hay servidor X local', async () => {
  const s = await x11Server(true);
  const free = createServer();
  await new Promise<void>((r) => free.listen(0, '127.0.0.1', () => r()));
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>((r) => free.close(() => r()));
  const c = new SshConnection({ id: 'x', name: 'x', folder: '', kind: 'ssh', host: '127.0.0.1', port: s.port, username: 'u', auth: 'password', x11Display: `127.0.0.1:${port - 6000}` }, deps(), 'cw');
  try {
    const ready = waitFor(c, 'listo');
    await c.open(80, 24);
    await ready;
    const warn = waitFor(c, 'No se pudo conectar con el servidor X local');
    c.write('xapp\r');
    await warn;
  } finally {
    c.close();
    s.server.close();
  }
});

// --- Servidor X integrado (Windows) ----------------------------------------------------------
// Los tests simulan Windows temporalmente (plataforma, resourcesPath y DISPLAY): el runner es
// Linux y `setupLocalXServer` lee esas tres cosas del proceso. Los tests del archivo se
// ejecutan en serie, así que la simulación no interfiere con el resto.

/** Ejecuta `fn` simulando Windows: platform «win32» y sin DISPLAY del entorno. */
async function asWin32<T>(fn: () => Promise<T>): Promise<T> {
  const prevPlatform = process.platform;
  const prevResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const prevDisplay = process.env.DISPLAY;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  delete process.env.DISPLAY; // sin DISPLAY del entorno: la fuente debe ser «predeterminado»
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: prevPlatform, configurable: true });
    if (prevResources) Object.defineProperty(process, 'resourcesPath', prevResources);
    else delete (process as unknown as { resourcesPath?: string }).resourcesPath;
    if (prevDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = prevDisplay;
  }
}

test('X11: localiza el ejecutable del servidor empaquetado (solo Windows)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-xc-'));
  mkdirSync(join(dir, 'xc'), { recursive: true });
  assert.equal(resolveServerExe(dir, 'linux'), null, 'fuera de Windows no se usa');
  assert.equal(resolveServerExe('', 'win32'), null, 'sin resourcesPath (modo desarrollo)');
  assert.equal(resolveServerExe(dir, 'win32'), null, 'el directorio existe pero falta el exe');
  const exe = join(dir, 'xc', 'vcxsrv.exe');
  writeFileSync(exe, '');
  assert.equal(resolveServerExe(dir, 'win32'), exe);
});

test('X11: el servidor empaquetado en xc.tar.gz se extrae una sola vez y se reutiliza', () => {
  // Paquete de prueba con la misma forma que el real: exe, DLL y subcarpetas anidadas.
  const src = mkdtempSync(join(tmpdir(), 'nexus-xc-src-'));
  writeFileSync(join(src, 'vcxsrv.exe'), 'MZ falso');
  writeFileSync(join(src, 'xkbcomp.exe'), Buffer.alloc(1300, 7)); // > 2 bloques de 512
  mkdirSync(join(src, 'fonts', '75dpi'), { recursive: true });
  writeFileSync(join(src, 'fonts', '75dpi', 'fonts.dir'), 'vacío\n');
  mkdirSync(join(src, 'xkbdata', 'symbols'), { recursive: true });
  writeFileSync(join(src, 'xkbdata', 'symbols', 'es'), Buffer.alloc(0));

  const res = mkdtempSync(join(tmpdir(), 'nexus-xc-res-'));
  mkdirSync(join(res, 'xc'));
  const tgz = join(res, 'xc', 'xc.tar.gz');
  assert.equal(packDir(src, tgz), 4);
  writeFileSync(`${tgz}.id`, 'prueba-1\n');

  // El tar que generamos es estándar: GNU tar lo lista igual (si está instalado).
  const gnu = spawnSync('tar', ['tzf', tgz], { encoding: 'utf8' });
  if (gnu.status === 0) {
    const files = gnu.stdout.split(/\r?\n/).filter((l) => l && !l.endsWith('/')).sort();
    assert.deepEqual(files, ['fonts/75dpi/fonts.dir', 'vcxsrv.exe', 'xkbcomp.exe', 'xkbdata/symbols/es']);
  }

  const cache = mkdtempSync(join(tmpdir(), 'nexus-xc-cache-'));
  const exe = resolveServerExe(res, 'win32', cache);
  assert.equal(exe, join(cache, 'prueba-1', 'vcxsrv.exe'));
  assert.equal(readFileSync(exe!, 'utf8'), 'MZ falso');
  assert.deepEqual(readFileSync(join(cache, 'prueba-1', 'xkbcomp.exe')), Buffer.alloc(1300, 7));
  assert.equal(readFileSync(join(cache, 'prueba-1', 'fonts', '75dpi', 'fonts.dir'), 'utf8'), 'vacío\n');
  assert.ok(existsSync(join(cache, 'prueba-1', 'xkbdata', 'symbols', 'es')));

  // Segunda vez: no vuelve a extraer (marcamos la copia y comprobamos que sigue ahí).
  writeFileSync(join(cache, 'prueba-1', 'marca'), '');
  assert.equal(resolveServerExe(res, 'win32', cache), exe);
  assert.ok(existsSync(join(cache, 'prueba-1', 'marca')));

  // Paquete nuevo (otra huella): se extrae aparte y se borra la copia anterior.
  writeFileSync(`${tgz}.id`, 'prueba-2\n');
  assert.equal(resolveServerExe(res, 'win32', cache), join(cache, 'prueba-2', 'vcxsrv.exe'));
  assert.deepEqual(readdirSync(cache), ['prueba-2']);
});

test('X11: el lector de tar no escribe fuera del destino', () => {
  const h = Buffer.alloc(1536, 0);
  h.write('../fuera.txt', 0, 'utf8');
  h.write('0000000000 ', 124, 'ascii');
  h.write('0', 156, 'ascii');
  const dest = mkdtempSync(join(tmpdir(), 'nexus-xc-evil-'));
  assert.throws(() => extractTar(h, join(dest, 'dentro')), /fuera del destino/);
});

test('X11: fuera de Windows, setupLocalXServer solo traduce el DISPLAY', async () => {
  const r = await setupLocalXServer(':7');
  assert.equal(r.display, ':7');
  assert.equal(r.target.number, 7);
  assert.equal(r.spawned, false, 'nunca se lanza nada fuera de Windows');
});

test('X11: si el usuario fijó su DISPLAY, no se lanza el servidor integrado', async () => {
  await asWin32(async () => {
    const r = await setupLocalXServer('127.0.0.1:1');
    assert.equal(r.display, '127.0.0.1:1');
    assert.equal(r.spawned, false, 'la elección del usuario manda');
  });
});

test('X11: sin servidor empaquetado devuelve el display por defecto sin colgarse', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'nexus-sinxc-'));
  await asWin32(async () => {
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = empty;
    const t0 = Date.now();
    const r = await setupLocalXServer();
    assert.equal(r.display, 'localhost:0.0');
    assert.equal(r.spawned, false, 'sin exe empaquetado no hay nada que lanzar');
    assert.ok(Date.now() - t0 < 2000, 'debe responder al instante, no esperar 8 s');
  });
});

test('X11: lanza el servidor empaquetado si no hay ninguno alcanzable y lo para al cerrar', async (t) => {
  if (process.platform !== 'linux') return t.skip('el exe falso es un script de shell (solo Linux)');
  // El display por defecto en Windows es :0 (puerto 6000); si algo ya escucha ahí, la sonda
  // daría positivo y no llegaríamos a la ruta de lanzamiento.
  try {
    await connectLocalX({ host: 'localhost', port: 6000, number: 0, screen: 0 });
    return t.skip('ya hay algo escuchando en el puerto 6000');
  } catch {
    /* puerto libre: podemos probar */
  }
  const res = mkdtempSync(join(tmpdir(), 'nexus-xc-spawn-'));
  mkdirSync(join(res, 'xc'), { recursive: true });
  // «vcxsrv.exe» falso: un servidor TCP mínimo en el puerto del display (6000), lo bastante
  // para que la sonda de `setupLocalXServer` dé positivo.
  writeFileSync(
    join(res, 'xc', 'vcxsrv.exe'),
    `#!/bin/sh\nexec ${process.execPath} -e "require('net').createServer((s)=>s.on('data',(d)=>s.end())).listen(6000)"\n`,
    { mode: 0o755 },
  );
  try {
    await asWin32(async () => {
      (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = res;
      const r = await setupLocalXServer();
      assert.equal(r.spawned, true, 'debería lanzar el servidor integrado');
      assert.equal(r.display, 'localhost:0.0');
      assert.equal(r.target.port, 6000);
    });
  } finally {
    stopLocalXServer();
  }
});

test('X11: parar el servidor integrado sin haberlo lanzado es inofensivo', () => {
  stopLocalXServer();
  stopLocalXServer();
});
