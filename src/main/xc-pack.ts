// Servidor X integrado (Windows) empaquetado en un único tar comprimido: resources/xc/xc.tar.gz.
//
// El .exe portable de electron-builder descomprime TODA la aplicación en %TEMP% cada vez que se
// abre (y la borra al cerrar). VcXsrv son ~3000 archivos sueltos (fuentes, mapas de teclas…) y el
// antivirus inspecciona cada uno, así que llevarlos sueltos hacía el arranque lentísimo aunque no se
// usara X11. Ahora van en un solo archivo y se extraen una única vez, la primera vez que hace falta
// el servidor X, a una caché persistente (ver `prepareXServerDir`).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** Extrae un tar ustar sin comprimir (el que genera scripts/tar-pack.mjs) en `dest`. Devuelve nº de archivos. */
export function extractTar(buf: Buffer, dest: string): number {
  const root = resolve(dest);
  let off = 0;
  let files = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const field = (start: number, len: number) => {
      const s = h.subarray(start, start + len);
      const z = s.indexOf(0);
      return (z === -1 ? s : s.subarray(0, z)).toString('utf8');
    };
    const prefix = field(345, 155);
    const name = (prefix ? `${prefix}/` : '') + field(0, 100);
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    off += 512;
    const target = resolve(root, name);
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`tar: ruta fuera del destino: ${name}`);
    if (type === '5') mkdirSync(target, { recursive: true });
    else if (type === '0') {
      if (off + size > buf.length) throw new Error('tar: archivo truncado');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf.subarray(off, off + size));
      files++;
    }
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

function packKey(tarPath: string): string {
  try {
    const id = readFileSync(`${tarPath}.id`, 'utf8').trim();
    if (/^[\w.-]{1,64}$/.test(id)) return id;
  } catch {
    /* sin huella: se usa tamaño y fecha */
  }
  const st = statSync(tarPath);
  return `${st.size.toString(36)}-${Math.floor(st.mtimeMs / 1000).toString(36)}`;
}

/**
 * Devuelve la carpeta con vcxsrv.exe lista para usar, extrayendo `tarPath` en `cacheRoot` si hace
 * falta. La subcarpeta se nombra con la huella del tar (archivo `<paquete>.id` que escribe
 * fetch-vcxsrv.mjs; si falta, tamaño y fecha), así que un paquete nuevo se extrae de nuevo y el
 * anterior se borra. La extracción se hace en una carpeta temporal y se renombra al final,
 * para que un cierre a medias no deje una caché incompleta.
 */
export function prepareXServerDir(tarPath: string, cacheRoot: string): string {
  const key = packKey(tarPath);
  const dir = join(cacheRoot, key);
  if (existsSync(join(dir, 'vcxsrv.exe'))) return dir;
  mkdirSync(cacheRoot, { recursive: true });
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  const raw = readFileSync(tarPath);
  extractTar(tarPath.endsWith('.gz') ? gunzipSync(raw) : raw, tmp);
  if (!existsSync(join(tmp, 'vcxsrv.exe'))) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error('el paquete del servidor X no contiene vcxsrv.exe');
  }
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  // Limpia versiones anteriores (best effort: puede haber un vcxsrv.exe viejo aún en marcha).
  try {
    for (const old of readdirSync(cacheRoot)) {
      if (old !== key) rmSync(join(cacheRoot, old), { recursive: true, force: true });
    }
  } catch {
    /* sin importancia */
  }
  return dir;
}
