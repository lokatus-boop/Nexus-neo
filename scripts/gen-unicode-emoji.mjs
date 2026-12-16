// Genera src/renderer/unicode-emoji.ts a partir de los datos oficiales de
// Unicode 15.0 (EastAsianWidth.txt y emoji/emoji-data.txt) + las tablas de
// combinantes de UnicodeV6 de xterm 6 (extraídas previously a txt).
//
// Uso: node scripts/gen-unicode-emoji.mjs [directorio-de-datos] [fichero-salida]
//
// El directorio de datos (por defecto, este directorio) debe contener:
//   EAW15.txt          https://unicode.org/Public/15.0.0/ucd/EastAsianWidth.txt
//   emojidata15.txt    https://unicode.org/Public/15.0.0/ucd/emoji/emoji-data.txt
//   bmp_combining.txt  rangos BMP_COMBINING de UnicodeV6.ts de @xterm/xterm
//   high_combining.txt rangos HIGH_COMBINING de UnicodeV6.ts de @xterm/xterm
//   bisearch.txt       función bisearch de UnicodeV6.ts de @xterm/xterm
// La salida por defecto es ../src/renderer/unicode-emoji.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const aqui = dirname(fileURLToPath(import.meta.url));
const dataDir = process.argv[2] || aqui;
const outFile = process.argv[3] || join(aqui, '..', 'src', 'renderer', 'unicode-emoji.ts');
const data = (name) => readFileSync(join(dataDir, name), 'utf8');

const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(4, '0');

// --- EastAsianWidth 15.0: rangos W y F ---
const eaw = [];
for (const line of data('EAW15.txt').split('\n')) {
  const m = line.match(/^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;([A-Z])\s*#/i);
  if (m && (m[3] === 'W' || m[3] === 'F')) {
    eaw.push([parseInt(m[1], 16), m[2] ? parseInt(m[2], 16) : parseInt(m[1], 16)]);
  }
}
const bmpWide = eaw.filter(([a]) => a < 0x10000);
const highWide = eaw.filter(([a]) => a >= 0x10000 && !(a >= 0x20000 && a <= 0x3fffd));

// --- emoji-data 15.0: Emoji=Yes y Emoji_Presentation=Yes ---
const yes = new Set();
const pres = new Set();
for (const line of data('emojidata15.txt').split('\n')) {
  const m = line.match(/^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?\s*;\s*(\w+)/);
  if (!m) continue;
  const a = parseInt(m[1], 16), b = m[2] ? parseInt(m[2], 16) : a;
  const set = m[3] === 'Emoji' ? yes : m[3] === 'Emoji_Presentation' ? pres : null;
  if (set) for (let c = a; c <= b; c++) set.add(c);
}
// Emojis de presentación por texto en U+2300-U+27BF, fusionados en rangos:
const textEmoji = [];
for (let c = 0x2300; c <= 0x27bf; c++) if (yes.has(c) && !pres.has(c)) textEmoji.push(c);
const textRanges = [];
for (const c of textEmoji) {
  const last = textRanges[textRanges.length - 1];
  if (last && c === last[1] + 1) last[1] = c; else textRanges.push([c, c]);
}

// --- validaciones (fallan ruidosamente si los datos cambian) ---
const inRanges = (list, c) => list.some(([a, b]) => c >= a && c <= b);
const must = (cond, msg) => { if (!cond) throw new Error('VALIDACION: ' + msg); };
must(inRanges(bmpWide, 0x2705), '2705 debe ser W');
must(inRanges(highWide, 0x1f600), '1F600 debe ser W');
must(inRanges(highWide, 0x1fae0), '1FAE0 debe ser W');
must(inRanges(textRanges, 0x2764), '2764 debe ser emoji de texto');
must(inRanges(textRanges, 0x26a0), '26A0 debe ser emoji de texto');
must(!inRanges(eaw, 0x2192), 'flecha 2192 no debe ser W');
must(!inRanges(eaw, 0x00a9), 'copyright no debe ser W');
must(!inRanges(eaw, 0x2605), 'estrella 2605 no debe ser W');
must(!inRanges(eaw, 0x1f1ea), 'indicador regional no debe ser W');
must(inRanges(eaw, 0x1f3fb), 'modificador de tono SI es W (por eso se comprueba antes)');

// --- Emojis de presentación por texto encima del BMP (U+10000-U+1FFFF) ---
// En Windows, macOS y Linux estos códigos de punto no tienen glifo en ninguna
// fuente de texto (Segoe UI Symbol cubre solo el BMP), así que el navegador
// siempre los pinta con la fuente de emojis a color (Segoe UI Emoji, Apple
// Color Emoji, Noto Color Emoji) a ~2 celdas, aunque Emoji_Presentation=No.
// Los planos CJK de expansión (U+20000+) ya miden 2 por regla propia y los
// rangos W ya cubiertos por highWide se omiten (idempotencia). Los indicadores
// regionales quedan excluidos solos: son Emoji_Presentation=Yes y deben medir
// 1 cada uno (el par forma la bandera de 2 celdas).
const highTextEmoji = [];
for (let c = 0x10000; c <= 0x1ffff; c++) {
  if (yes.has(c) && !pres.has(c) && !inRanges(highWide, c)) highTextEmoji.push(c);
}
const highTextRanges = [];
for (const c of highTextEmoji) {
  const last = highTextRanges[highTextRanges.length - 1];
  if (last && c === last[1] + 1) last[1] = c; else highTextRanges.push([c, c]);
}
must(inRanges(highTextRanges, 0x1f5fa), '1F5FA (mapa) debe ser emoji de texto SMP');
must(inRanges(highTextRanges, 0x1f321), '1F321 (termómetro) debe ser emoji de texto SMP');
must(inRanges(highTextRanges, 0x1f3f3), '1F3F3 (bandera blanca) debe ser emoji de texto SMP');
must(inRanges(highTextRanges, 0x1f441), '1F441 (ojo) debe ser emoji de texto SMP');
must(!inRanges(highTextRanges, 0x1f1e6), 'indicador regional NO debe entrar (mide 1, par = 2)');
must(!inRanges(highTextRanges, 0x1f3fb), 'modificador de tono NO debe entrar (mide 0)');
must(!inRanges(highTextRanges, 0x1f600), '1F600 es Emoji_Presentation (lo cubre la tabla W)');
must(!inRanges(highTextRanges, 0x17000), 'Tangut no es emoji (lo cubre la tabla W)');

// --- formato de tablas TS (4 rangos por línea) ---
const fmt = (ranges) => {
  const out = [];
  for (let i = 0; i < ranges.length; i += 4) {
    out.push('  ' + ranges.slice(i, i + 4)
      .map(([a, b]) => a === b ? `[${hex(a)}, ${hex(a)}]` : `[${hex(a)}, ${hex(b)}]`)
      .join(', ') + ',');
  }
  return out.join('\n');
};

const bmpCombining = data('bmp_combining.txt').trimEnd();
const highCombining = data('high_combining.txt').trimEnd();
const bisearch = data('bisearch.txt').trimEnd();

const content = `// Proveedor de anchos Unicode con soporte de emojis para los terminales xterm.js.
//
// El proveedor «UnicodeV6» que trae xterm 6 (tabla heredada de Node 6, época de
// Unicode 8, ~2015) considera que TODO punto de código por encima de U+FFFF
// mide 1: los emojis
// (U+1F600, U+1F389, U+2705, ...) reciben solo una celda en el búfer, pero el
// navegador los pinta con ~2 celdas de ancho usando la fuente de reserva
// (Segoe UI Emoji en Windows). Resultado: el emoji desborda su celda y el
// siguiente carácter le pinta encima la mitad derecha («emoji partido»).
//
// Este proveedor conserva todo el comportamiento de UnicodeV6 y añade:
//
//  1. Los rangos W/F oficiales de East Asian Width 15.0 que faltaban (todos los
//     emojis con presentación emoji son W; también escrituras de ancho doble
//     como Tangut o hangul extendido): miden 2.
//  2. Los emojis de presentación por texto (Emoji=Yes, Emoji_Presentation=No)
//     miden 2: en el BMP dentro de U+2300-U+27BF (p. ej. U+2764 corazón,
//     U+26A0 aviso) y encima del BMP (p. ej. U+1F5FA mapa, U+1F321
//     termómetro, U+1F3F3 bandera blanca), porque en Windows/macOS/Linux esos
//     códigos de punto solo tienen glifo en fuentes de emojis a color, que el
//     navegador pinta a ~2 celdas aunque la presentación por defecto sea
//     «texto». Sin esto, la secuencia «carácter + VS16 (U+FE0F)» se recortaría
//     con el carácter siguiente. Fuera de esos casos, los símbolos de uso
//     textual común (U+00A9, U+2122, flechas U+2190-U+21BB, U+2605, dígitos)
//     conservan su ancho de 1.
//  3. Los modificadores de tono de piel (U+1F3FB-U+1F3FF) miden 0 para unirse
//     al emoji base sin añadir celdas (aunque Unicode 15 los marque W), igual
//     que ya hacen el ZWJ (U+200D) y los selectores de variación (U+FE0F).
//
// Limitación conocida: xterm mide carácter a carácter, así que las secuencias
// ZWJ (familias, etc.) ocupan la suma de sus componentes; al menos ya no se
// solapan ni se recortan entre sí.
//
// Datos: EastAsianWidth.txt y emoji/emoji-data.txt de Unicode 15.0
// (https://unicode.org, licencia Unicode). Lógica y tablas de combinantes de
// base: UnicodeV6.ts de @xterm/xterm
// (Copyright (c) 2019 The xterm.js authors, licencia MIT).

/** Nombre de versión para registrarse con \`Terminal.unicode.register\`. */
export const UNICODE_EMOJI_VERSION = '15.0-emoji';

// Rangos de combinantes (ancho 0) idénticos a UnicodeV6 de xterm 6:
${bmpCombining}

${highCombining}

// East Asian Width 15.0, propiedad W o F, en el BMP. Solapan en parte con la
// base de UnicodeV6 (rellenar 2 dos veces es idempotente) y añaden rangos que
// V6 no conocía (hangul extendido, símbolos de unidades, etc.).
const BMP_WIDE_EAW15: [number, number][] = [
${fmt(bmpWide)}
];

// Emojis con Emoji=Yes y Emoji_Presentation=No en U+2300-U+27BF (emoji-data
// 15.0): sin este caso, «U+2764 + U+FE0F» mediría 1 celda y el glifo a doble
// ancho que pinta el navegador se recortaría con el carácter siguiente.
const BMP_TEXT_EMOJI: [number, number][] = [
${fmt(textRanges)}
];

// East Asian Width 15.0 W/F por encima del BMP, fuera de los planos de
// expansión CJK (U+20000-U+3FFFD) que ya cubre la regla de UnicodeV6. Incluye
// todos los emojis modernos de presentación emoji (son W) y escrituras
// antiguas de ancho doble (Tangut, khitan menor, nushu, etc.).
const HIGH_WIDE_EAW15: [number, number][] = [
${fmt(highWide)}
];

// Emojis de presentación por texto encima del BMP (emoji-data 15.0, solo
// U+10000-U+1FFFF): sin glifo en fuentes de texto de estas plataformas, el
// navegador los pinta con la fuente de emojis a color a ~2 celdas.
const HIGH_TEXT_EMOJI: [number, number][] = [
${fmt(highTextRanges)}
];

// Modificadores de tono de piel: ancho 0 para unirse al emoji base.
const HIGH_EMOJI_MODIFIERS: [number, number][] = [[0x1F3FB, 0x1F3FF]];

// Tabla de búsqueda del BMP, inicializada de forma perezosa en el primer uso.
let table: Uint8Array | undefined;

${bisearch}

function initTable(): Uint8Array {
  const t = new Uint8Array(65536);
  t.fill(1);
  t[0] = 0;
  t.fill(0, 1, 32);
  t.fill(0, 0x7f, 0xa0);
  // Rangos base de UnicodeV6 (sin cambios):
  t.fill(2, 0x1100, 0x1160);
  t[0x2329] = 2;
  t[0x232a] = 2;
  t.fill(2, 0x2e80, 0xa4d0);
  t[0x303f] = 1;
  t.fill(2, 0xac00, 0xd7a4);
  t.fill(2, 0xf900, 0xfb00);
  t.fill(2, 0xfe10, 0xfe1a);
  t.fill(2, 0xfe30, 0xfe70);
  t.fill(2, 0xff00, 0xff61);
  t.fill(2, 0xffe0, 0xffe7);
  // Anchos modernos de East Asian Width 15.0 (idempotente sobre la base):
  for (const [a, b] of BMP_WIDE_EAW15) t.fill(2, a, b + 1);
  // Emojis de presentación por texto de U+2300-U+27BF:
  for (const [a, b] of BMP_TEXT_EMOJI) t.fill(2, a, b + 1);
  // Combinantes al final, como en UnicodeV6, para que pisen a los anchos
  // previos (p. ej. U+200D ZWJ y U+FE0F VS16 dentro de rangos «anchos»):
  for (const r of BMP_COMBINING) t.fill(0, r[0], r[1] + 1);
  return t;
}

export class UnicodeEmojiProvider {
  public readonly version = UNICODE_EMOJI_VERSION;

  public wcwidth(num: number): 0 | 1 | 2 {
    if (num < 32) return 0;
    if (num < 127) return 1;
    if (num < 65536) return (table ??= initTable())[num] as 0 | 1 | 2;
    if (bisearch(num, HIGH_COMBINING)) return 0;
    // Modificadores de tono de piel: aunque Unicode 15 los marque W, en un
    // terminal deben unirse al emoji base (pulgar + tono = una sola figura de
    // ancho 2), así que se comprueban ANTES que la tabla de anchos.
    if (bisearch(num, HIGH_EMOJI_MODIFIERS)) return 0;
    if (bisearch(num, HIGH_WIDE_EAW15)) return 2;
    if (bisearch(num, HIGH_TEXT_EMOJI)) return 2;
    if ((num >= 0x20000 && num <= 0x2fffd) || (num >= 0x30000 && num <= 0x3fffd)) return 2;
    return 1;
  }

  // Misma lógica y codificación de bits que UnicodeV6.charProperties con
  // UnicodeService.createPropertyValue(0, width, shouldJoin):
  // estado (24 bits, siempre 0) | ancho (2 bits) | shouldJoin (1 bit).
  public charProperties(codepoint: number, preceding: number): number {
    let width = this.wcwidth(codepoint);
    let shouldJoin = width === 0 && preceding !== 0;
    if (shouldJoin) {
      const oldWidth = ((preceding >> 1) & 0x3) as 0 | 1 | 2;
      if (oldWidth === 0) {
        shouldJoin = false;
      } else if (oldWidth > width) {
        width = oldWidth;
      }
    }
    return ((width & 3) << 1) | (shouldJoin ? 1 : 0);
  }
}
`;

writeFileSync(outFile, content);
console.log('OK: unicode-emoji.ts generado,', content.split('\n').length, 'líneas');
