// Escritor mínimo de tar (ustar, opcionalmente con gzip) sin dependencias externas. Lo usa
// fetch-vcxsrv.mjs para empaquetar el servidor X integrado en UN solo archivo: el .exe portable
// de Windows descomprime todo su contenido en %TEMP% en cada arranque y el antivirus inspecciona
// cada archivo, así que 3000 archivos sueltos de VcXsrv (fuentes, mapas de teclas…) lo ralentizaban
// muchísimo. El lector correspondiente está en src/main/xc-pack.ts.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { gzipSync } from 'node:zlib';

function octal(n, len) {
  return n.toString(8).padStart(len - 1, '0') + '\0';
}

function header(name, size, type) {
  const h = Buffer.alloc(512, 0);
  if (Buffer.byteLength(name) > 100) throw new Error(`tar-pack: ruta demasiado larga para ustar: ${name}`);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(type === '5' ? 0o755 : 0o644, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii'); // uid
  h.write(octal(0, 8), 116, 'ascii'); // gid
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(0, 12), 136, 'ascii'); // mtime fijo: el tar sale idéntico en cada build
  h.write('        ', 148, 'ascii'); // checksum provisional (8 espacios)
  h.write(type, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 'ascii');
  return h;
}

/**
 * Empaqueta el contenido de `dir` (recursivo, orden estable) en el tar `out`, comprimido con gzip si
 * `out` acaba en .gz (VcXsrv: 67 MB → 31 MB). Devuelve nº de archivos.
 */
export function packDir(dir, out) {
  const parts = [];
  let files = 0;
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const a = join(abs, e.name);
      const r = rel ? posix.join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        parts.push(header(`${r}/`, 0, '5'));
        walk(a, r);
      } else if (e.isFile()) {
        const data = readFileSync(a);
        parts.push(header(r, statSync(a).size, '0'), data);
        const pad = (512 - (data.length % 512)) % 512;
        if (pad) parts.push(Buffer.alloc(pad, 0));
        files++;
      }
    }
  };
  walk(dir, '');
  parts.push(Buffer.alloc(1024, 0)); // dos bloques vacíos = fin de archivo
  const tar = Buffer.concat(parts);
  writeFileSync(out, out.endsWith('.gz') ? gzipSync(tar, { level: 9 }) : tar);
  return files;
}
