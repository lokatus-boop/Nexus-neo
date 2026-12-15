import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSshConfig, buildNexusExport, parseNexusExport, parseMobaXterm, looksEncrypted } from '../src/main/importers';
import { parseQuickConnect } from '../src/renderer/quick-connect';
import { buildExternalCommand } from '../src/main/protocols/external';
import { DEFAULT_SETTINGS } from '../src/main/store';

const CONFIG = `
Host *
  ServerAliveInterval 30

Host bastion
  HostName 203.0.113.10
  User admin
  Port 2222

Host web # servidor web
  HostName 10.0.0.5
  User deploy
  IdentityFile ~/.ssh/id_web
  ProxyJump bastion
  ForwardX11 yes
  LocalForward 8080 localhost:80
  DynamicForward 1080
`;

test('importa ~/.ssh/config con saltos y túneles', () => {
  const s = parseSshConfig(CONFIG);
  assert.equal(s.length, 2);
  const bastion = s.find((x) => x.name === 'bastion')!;
  const web = s.find((x) => x.name === 'web')!;
  assert.equal(bastion.host, '203.0.113.10');
  assert.equal(bastion.port, 2222);
  assert.equal(web.auth, 'key');
  assert.equal(web.keyPath, '~/.ssh/id_web');
  assert.equal(web.jumpSessionId, bastion.id);
  assert.equal(web.x11, true);
  assert.deepEqual(web.tunnels!.map((t) => [t.type, t.bindPort, t.destHost, t.destPort]), [
    ['local', 8080, 'localhost', 80],
    ['dynamic', 1080, '', 0],
  ]);
});

test('exportación propia: ida y vuelta con nuevos ids', () => {
  const s = parseSshConfig(CONFIG);
  const back = parseNexusExport(buildNexusExport(s));
  assert.equal(back.length, 2);
  assert.notEqual(back[0].id, s[0].id);
  const web = back.find((x) => x.name === 'web')!;
  assert.equal(web.jumpSessionId, back.find((x) => x.name === 'bastion')!.id);
  assert.throws(() => parseNexusExport('{"foo":1}'));
});

test('conexión rápida', () => {
  assert.deepEqual(
    (({ kind, username, host, port }) => ({ kind, username, host, port }))(parseQuickConnect('root@10.0.0.1:2200')!),
    { kind: 'ssh', username: 'root', host: '10.0.0.1', port: 2200 },
  );
  assert.equal(parseQuickConnect('telnet://router')!.port, 23);
  assert.equal(parseQuickConnect('rdp://win10')!.kind, 'rdp');
  assert.equal(parseQuickConnect('[::1]:22')!.host, '::1');
  assert.equal(parseQuickConnect(''), null);
});

test('comando de cliente RDP/VNC externo', () => {
  const rdp = { id: '1', name: 'w', folder: '', kind: 'rdp' as const, host: 'win', port: 3389, username: 'ana' };
  assert.deepEqual(buildExternalCommand(rdp, DEFAULT_SETTINGS, 'win32'), { command: 'mstsc.exe', args: ['/v:win:3389'] });
  const lin = buildExternalCommand(rdp, DEFAULT_SETTINGS, 'linux');
  assert.equal(lin.command, 'xfreerdp');
  assert.ok(lin.args.includes('/u:ana'));
  assert.deepEqual(buildExternalCommand({ ...rdp, kind: 'vnc', port: 5901 }, DEFAULT_SETTINGS, 'linux'), { command: 'vncviewer', args: ['win::5901'] });
});

// ---------------------------------------------------------------------------
// MobaXterm (MobaXterm.ini / .mxtsessions)
// ---------------------------------------------------------------------------

const MOBA_INI = `; MobaXterm professional 26.3
[MobaXterm]
Version=26.3
[Passwords]
Password0=algo-cifrado-que-no-se-debe-leer
[Bookmarks]
SubRep=Producción
ImgNum=7
; Línea real tal y como la escribe MobaXterm (login por defecto).
Reference Session= #109#0%localhost%22%<default>%%-1%-1%%%%%0%0%0%%%-1%0%0%0%%1080%%0%0%1%%0%%%%0%-1%-1%0#MobaFont%10%0%0%-1%15%236,236,236%30,30,30%180,180,192%0%-1%0%%xterm%-1%0%_Std_Colors_0_%80%24%0%0%-1%<none>%%0%0%-1%-1#0# #-1
; SSH con usuario, X11, gateway y clave privada (_CurrentDrive_ = C:).
salto= #109#0%bastion.example.net%2222%ops#0# #-1
web= #109#0%10.0.0.5%22%admin%%-1%%%bastion.example.net%2222%ops%0%0%0%_CurrentDrive_:\\keys\\a.ppk#0# #-1
; SSH sin usuario concreto (campo 3 vacío) y sin clave.
demo= #109#0%ssh-web.example.invalid%22%%%%0%%%%0%0%0%0%#0# #-1
; RDP con dominio.
win= #91#4%win10.example.net%%CORP\\ana#0# #-1
; RDP con gateway SSH (campo 13): se importa directo y se avisa.
win-gw= #91#4%win11.example.net%%ana%%%%%%%%%%gw.example.net%22%ops#0# #-1
; VNC: campo 3 es auto-escala (¡no es usuario!), 4 solo lectura.
vnc= #128#5%192.0.2.31%%-1%-1%%%%%%%%%%2%proxy.example.net#0# #-1
; VNC con gateway SSH (campo 5): aviso.
vnc-gw= #128#5%192.0.2.42%5900%%0%salto%22%ops#0# #-1
; SFTP: clave en el campo 9; el 14 es la contraseña del proxy y NO se importa.
archivos= #140#7%files.example.net%22%ana%-1%-1%%0%0%_CurrentDrive_:\\keys\\sftp.ppk%2%proxy.example.net%1080%proxyuser%SECRETA#0# #-1
; Serie: dispositivo en el campo 8, velocidad en el 2.
consola= #131#8%-2%115200%3%0%0%1%2%COM1#0# #-1
; Telnet y Mosh.
router= #111#1%192.0.2.1#0# #-1
shell= #121#12%5.6.7.8#0# #-1
; Tipos sin equivalente: se omiten y se cuentan.
ftp= #117#6%ftp.example.net%21#0# #-1
xdmcp= #113#3%192.0.2.9#0# #-1
[Bookmarks_1]
SubRep=Local\\Gabinete
ImgNum=7
portátil= #109#0%192.168.1.50%22%deck#0# #-1
[Bookmarks_2]
ImgNum=7
suelto= #109#0%192.168.1.99%22#0# #-1
[PortForwarding]
0000.DemoWebLocal=Local;demo@ssh-web.example.invalid:22;127.0.0.1:8080;18080;0;No SSH key selected;0.0.0.0;No proxy selected;0
0001.DemoWebRemoto=Remote;demo@ssh-web.example.invalid:22;127.0.0.1:9000;9001;0;No SSH key selected;127.0.0.1;No proxy selected;0
0002.DemoSocks=Dynamic;demo@ssh-web.example.invalid:22;;1080;0;No SSH key selected;127.0.0.1;No proxy selected;0
0003.OtroServidor=Local;ana@otro.example.net:22;127.0.0.1:80;10080;0;No SSH key selected;127.0.0.1;No proxy selected;0
0004.ConClave=Local;demo@ssh-web.example.invalid:22;127.0.0.1:443;18443;0;C:\\keys\\tun.ppk;127.0.0.1;No proxy selected;0
`;

test('MobaXterm: sesiones por tipo, carpetas y campos', () => {
  const { sessions, skipped, warnings } = parseMobaXterm(MOBA_INI);
  const byName = new Map(sessions.map((s) => [s.name, s]));

  // La línea real del gist: «<default>» no se copia como usuario; X11 activado.
  const ref = byName.get('Reference Session')!;
  assert.equal(ref.kind, 'ssh');
  assert.equal(ref.host, 'localhost');
  assert.equal(ref.port, 22);
  assert.equal(ref.username, undefined);
  assert.equal(ref.x11, true);
  assert.equal(ref.folder, 'Importadas/MobaXterm/Producción');

  // SSH completo: usuario, X11, gateway resuelto y clave con _CurrentDrive_.
  const web = byName.get('web')!;
  const bastion = byName.get('salto')!;
  assert.equal(bastion.username, 'ops');
  assert.equal(bastion.port, 2222);
  assert.equal(web.username, 'admin');
  assert.equal(web.x11, true);
  assert.equal(web.auth, 'key');
  assert.equal(web.keyPath, 'C:\\keys\\a.ppk');
  assert.equal(web.jumpSessionId, bastion.id);

  // Sin clave: autenticación por contraseña.
  const demo = byName.get('demo')!;
  assert.equal(demo.auth, 'password');
  assert.equal(demo.keyPath, undefined);
  assert.equal(demo.username, undefined);

  // RDP con «DOMINIO\usuario» separado.
  const win = byName.get('win')!;
  assert.equal(win.kind, 'rdp');
  assert.equal(win.rdpDomain, 'CORP');
  assert.equal(win.username, 'ana');
  assert.equal(win.port, 3389);

  // VNC: el campo 3 (auto-escala) nunca es usuario; solo lectura en el 4.
  const vnc = byName.get('vnc')!;
  assert.equal(vnc.kind, 'vnc');
  assert.equal(vnc.host, '192.0.2.31');
  assert.equal(vnc.port, 5900);
  assert.equal(vnc.username, undefined);
  assert.equal(vnc.vncViewOnly, true);
  const vncGw = byName.get('vnc-gw')!;
  assert.equal(vncGw.vncViewOnly, undefined);
  assert.equal(vncGw.port, 5900);

  // SFTP = SSH con autoSftp; clave del campo 9; jamás la contraseña del proxy.
  const sftp = byName.get('archivos')!;
  assert.equal(sftp.kind, 'ssh');
  assert.equal(sftp.autoSftp, true);
  assert.equal(sftp.username, 'ana');
  assert.equal(sftp.auth, 'key');
  assert.equal(sftp.keyPath, 'C:\\keys\\sftp.ppk');
  assert.notEqual(sftp.keyPath, 'SECRETA');
  assert.equal(sftp.x11, undefined); // campo 5 de SFTP es compresión, no X11.

  // Serie: dispositivo del campo 8 y velocidad del 2.
  const ser = byName.get('consola')!;
  assert.equal(ser.kind, 'serial');
  assert.equal(ser.serialPath, 'COM1');
  assert.equal(ser.baudRate, 115200);

  // Telnet y Mosh.
  assert.equal(byName.get('router')!.kind, 'telnet');
  assert.equal(byName.get('router')!.port, 23);
  assert.equal(byName.get('shell')!.kind, 'mosh');

  // Carpetas: SubRep por sección con «\\» entre niveles; sin SubRep, raíz.
  assert.equal(byName.get('portátil')!.folder, 'Importadas/MobaXterm/Local/Gabinete');
  assert.equal(byName.get('suelto')!.folder, 'Importadas/MobaXterm');

  // FTP y XDMCP se omiten con conteo.
  assert.equal(skipped, 2);
  assert.equal(byName.has('ftp'), false);

  // Avisos por gateways SSH no traducidos (RDP y VNC).
  assert.ok(warnings.some((w) => w.includes('win-gw')));
  assert.ok(warnings.some((w) => w.includes('vnc-gw')));
});

test('MobaXterm: túneles emparejados, huérfanos y avisos', () => {
  const { sessions, unmatchedTunnels, warnings } = parseMobaXterm(MOBA_INI);
  const demo = sessions.find((s) => s.name === 'demo')!;

  assert.equal(unmatchedTunnels.length, 1);
  assert.equal(unmatchedTunnels[0].name, 'OtroServidor');
  assert.equal(unmatchedTunnels[0].sshHost, 'otro.example.net');

  const tunnels = demo.tunnels!;
  assert.equal(tunnels.length, 4);
  assert.deepEqual(
    tunnels.map((t) => [t.name, t.type, t.bindHost, t.bindPort, t.destHost, t.destPort, t.autoStart]),
    [
      ['DemoWebLocal', 'local', '0.0.0.0', 18080, '127.0.0.1', 8080, false],
      ['DemoWebRemoto', 'remote', '127.0.0.1', 9001, '127.0.0.1', 9000, false],
      ['DemoSocks', 'dynamic', '127.0.0.1', 1080, '', 0, false],
      ['ConClave', 'local', '127.0.0.1', 18443, '127.0.0.1', 443, false],
    ],
  );

  // La clave dedicada del túnel no se importa: se avisa.
  assert.ok(warnings.some((w) => w.includes('ConClave') && w.includes('C:\\keys\\tun.ppk')));
});

test('MobaXterm: archivo que no es de MobaXterm', () => {
  assert.throws(() => parseMobaXterm('[General]\nFoo=bar\n'), /MobaXterm/);
});

test('MobaXterm: detecta un .mobaconf cifrado/binario frente a texto real', () => {
  // Datos pseudoaleatorios (como un .mobaconf cifrado): muchos controles → cifrado.
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256;
  const binario = Buffer.from(Array.from({ length: 4096 }, rnd));
  assert.equal(looksEncrypted(binario), true);
  // UTF-16 con BOM: medio bytes 0x00 → también se detecta.
  assert.equal(looksEncrypted(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(200)])), true);
  // INI de texto con acentos españoles (CP1252 y UTF-8) → texto legítimo.
  const ini = Buffer.from('[Bookmarks]\nserv= #109#0%192.0.2.1%22%administrador#0# #-1\r\n;comentario «utf-8» ✓\r\n', 'utf8');
  assert.equal(looksEncrypted(ini), false);
  // Trozos diminutos: no hay muestra suficiente, no se marca.
  assert.equal(looksEncrypted(binario.subarray(0, 32)), false);
});
