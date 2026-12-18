// Descarga VcXsrv (servidor X para Windows, GPL-3.0) y deja un subconjunto funcional en
// resources/xc, que electron-builder empaqueta como extraResources («resources/xc» → «xc»).
// El servidor va dentro de UN solo archivo, resources/xc/xc.tar.gz (más su licencia al lado): el .exe
// portable descomprime toda la app en %TEMP% en cada arranque y ~3000 archivos sueltos lo hacían
// lentísimo. La app lo extrae una única vez cuando hace falta (src/main/xc-pack.ts).
// El build Windows lanza ese servidor cuando no hay ninguno alcanzable (ver src/main/x11.ts),
// para que el modo portable sea autosuficiente sin instalar nada en el equipo del usuario.
//
// Uso: node scripts/fetch-vcxsrv.mjs   (o npm run fetch:xc)
// Requisitos: 7-Zip en el PATH (7z/7za/7zr) para descomprimir el instalador NSIS.
// Es idempotente: si resources/xc ya tiene la versión correcta, no hace nada.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { packDir } from './tar-pack.mjs';

const VERSION = '21.1.16.1'; // etiqueta del release en github.com/marchaesen/vcxsrv
const ASSET = `vcxsrv-64.21.1.16.1.installer.noadmin.exe`;
const INSTALLER_URL = `https://github.com/marchaesen/vcxsrv/releases/download/${VERSION}/${ASSET}`;
const SHA256 = 'dea6c7d67d3d15b4ed45c87b63a83c88f4aceaaef5425630f0e97a0bad70d620';
const COPYING_URL = 'https://raw.githubusercontent.com/marchaesen/vcxsrv/master/COPYING'; // texto GPL-3.0

const CACHE = join('resources', '.cache');
const OUT = join('resources', 'xc');
const STAGE = join(CACHE, 'xc'); // subconjunto suelto, antes de empaquetarlo en xc.tar.gz
const TAR = join(OUT, 'xc.tar.gz');
const MARKER = join(OUT, `.vcxsrv-version`);
// Cambia este número si cambia la selección de archivos o el formato (fuerza a regenerar el paquete).
const PACK_REV = 3;

// Qué se empaqueta: el servidor, sus DLL y los datos que necesita en tiempo de ejecución
// (mapas de teclas, cursor/bitmaps, traducciones y un subconjunto de fuentes). Se omiten a
// propósito instaladores auxiliares, aplicaciones de ejemplo (xclock, xcalc, xlaunch, plink…)
// y familias de fuentes redundantes para no inflar el portable (~65 MB en vez de ~100 MB).
const TOP_FILES = [
  'vcxsrv.exe',
  // XWin compila el mapa de teclas al arrancar lanzando xkbcomp; sin este ejecutable el servidor
  // aborta con «Failed to activate virtual core keyboard: 2» (issue #3 de marchaesen/vcxsrv).
  // Solo necesita libX11.dll y VCRUNTIME140.dll, que ya van en esta lista.
  'xkbcomp.exe',
  '.Xdefaults',
  'X0.hosts',
  'XErrorDB',
  'XtErrorDB',
  'Xcms.txt',
  'system.XWinrc',
  'xkeysymdb',
  // DLLs de las que depende vcxsrv.exe
  'dxtn.dll',
  'freetype.dll',
  'libX11.dll',
  'libXau.dll',
  'libXext.dll',
  'libXmu.dll',
  'libcrypto-3-x64.dll',
  'libgcc_s_sjlj-1.dll',
  'libiconv-2.dll',
  'libwinpthread-1.dll',
  'libxcb.dll',
  'libxml2-2.dll',
  'msvcp140.dll',
  'swrast_dri.dll',
  'swrastwgl_dri.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'zlib1.dll',
];
const TOP_DIRS = ['bitmaps', 'locale', 'xkbdata'];
const FONT_ITEMS = ['fonts.conf', 'encodings', '75dpi', 'misc', 'TTF', 'cyrillic'];

function fail(msg) {
  console.error(`fetch-vcxsrv: ${msg}`);
  process.exit(1);
}

function find7z() {
  for (const bin of ['7z', '7za', '7zr']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (!r.error) return bin;
  }
  return null;
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) fail(`no se pudo descargar ${url} (HTTP ${res.status})`);
  await pipeline(res.body, createWriteStream(dest));
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function dirSizeMb(dir) {
  let total = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else total += statSync(p).size;
    }
  };
  walk(dir);
  return (total / (1024 * 1024)).toFixed(1);
}

// --- ¿Ya está? ---------------------------------------------------------------------------
if (existsSync(MARKER) && readFileSync(MARKER, 'utf8').trim() === `${VERSION}+${PACK_REV}` && existsSync(TAR)) {
  console.log(`fetch-vcxsrv: resources/xc ya contiene VcXsrv ${VERSION}; nada que hacer.`);
  process.exit(0);
}

const sevenZip = find7z();
if (!sevenZip) fail('no hay 7-Zip en el PATH (instala p7zip-full en Linux o 7-Zip en Windows)');

mkdirSync(CACHE, { recursive: true });
const installer = join(CACHE, ASSET);
if (!existsSync(installer)) {
  console.log(`fetch-vcxsrv: descargando ${INSTALLER_URL}`);
  await download(INSTALLER_URL, installer);
} else {
  console.log(`fetch-vcxsrv: usando caché ${installer}`);
}
const hash = sha256File(installer);
if (hash !== SHA256) fail(`SHA256 del instalador no coincide: ${hash}\n  esperado: ${SHA256}`);
console.log(`fetch-vcxsrv: SHA256 ok (${hash.slice(0, 16)}…)`);

// --- Extraer -----------------------------------------------------------------------------
const extractDir = join(CACHE, 'extract');
rmSync(extractDir, { recursive: true, force: true });
mkdirSync(extractDir, { recursive: true });
const r = spawnSync(sevenZip, ['x', `-o${extractDir}`, '-y', installer], { encoding: 'utf8' });
if (r.status !== 0) fail(`7-Zip no pudo extraer el instalador:\n${(r.stdout || '') + (r.stderr || '')}`);
if (!existsSync(join(extractDir, 'vcxsrv.exe'))) fail('la extracción no contiene vcxsrv.exe');

// --- Componer el subconjunto y empaquetarlo en resources/xc/xc.tar.gz --------------------------
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
for (const f of TOP_FILES) {
  const src = join(extractDir, f);
  if (!existsSync(src)) fail(`faltaba «${f}» en la extracción (¿cambió el paquete?)`);
  cpSync(src, join(STAGE, f));
}
mkdirSync(join(STAGE, 'fonts'), { recursive: true });
for (const d of TOP_DIRS) cpSync(join(extractDir, d), join(STAGE, d), { recursive: true });
for (const f of FONT_ITEMS) cpSync(join(extractDir, 'fonts', f), join(STAGE, 'fonts', f), { recursive: true });
const stageMb = dirSizeMb(STAGE);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const packed = packDir(STAGE, TAR);
// Huella del paquete: la app la usa para saber si su copia extraída está al día.
writeFileSync(`${TAR}.id`, `${VERSION}-${sha256File(TAR).slice(0, 16)}\n`);
rmSync(STAGE, { recursive: true, force: true });

// Licencia: el texto GPL-3.0 completo + un aviso de qué es esto y de dónde sale.
await download(COPYING_URL, join(OUT, 'GPL-3.0.txt'));
writeFileSync(
  join(OUT, 'LEAVENTE.md'),
  `# Servidor X integrado: VcXsrv ${VERSION}

Nexus Neo incluye este servidor X para Windows para que el reenvío X11 y el
portapapeles compartido funcionen sin instalar nada extra en el equipo. Se
lanza como **proceso separado** únicamente cuando no hay ningún servidor X
alcanzable, y se detiene al cerrar Nexus Neo.

- Programa: VcXsrv ${VERSION}
- Licencia: GNU GPL v3 (texto completo en GPL-3.0.txt; NOTICE propio en bitmaps/COPYING)
- Código fuente: https://github.com/marchaesen/vcxsrv
- Release original: https://github.com/marchaesen/vcxsrv/releases/tag/${VERSION}
- Instalador (SHA256 ${SHA256}): ${INSTALLER_URL}

Nexus Neo (MIT) no enlaza ni deriva de este componente: lo ejecuta como proceso
independiente, de modo que su licencia no se ve afectada (mera agregación).

Se incluye un subconjunto deliberado del paquete original: el servidor, la utilidad xkbcomp (que
necesita para compilar el mapa de teclas), sus DLL y datos de ejecución (teclas xkb, bitmaps de
cursor, traducciones y fuentes 75dpi/misc/TTF/cyrillic/encodings). Se omiten instaladores
auxiliares, aplicaciones de ejemplo y familias de fuentes redundantes (100dpi, OTF, Type1,
Speedo, terminus-font) para reducir el tamaño del portable.

Todo el servidor va dentro de \`xc.tar.gz\` (un único archivo, para que el .exe portable arranque
rápido); Nexus Neo lo extrae la primera vez que necesita el servidor X en su carpeta de datos
(\`xserver/\`) y lo reutiliza después.

`,
);
writeFileSync(MARKER, `${VERSION}+${PACK_REV}\n`);

rmSync(extractDir, { recursive: true, force: true });
console.log(`fetch-vcxsrv: listo. resources/xc/xc.tar.gz = VcXsrv ${VERSION} (${packed} archivos, ${stageMb} MB)`);
