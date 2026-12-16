// Tests del proveedor de anchos Unicode con emojis (src/renderer/unicode-emoji.ts).
// El módulo es puro (sin DOM ni dependencias), se importa directamente.
// Los casos verifican la política documentada en la cabecera del módulo,
// generadas de los datos oficiales Unicode 15.0 (EastAsianWidth + emoji-data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UnicodeEmojiProvider, UNICODE_EMOJI_VERSION } from '../src/renderer/unicode-emoji';

const p = new UnicodeEmojiProvider();

// Extractores idénticos a los de UnicodeService de xterm (codificación de bits
// de charProperties: ancho en bits 1-2, shouldJoin en el bit 0).
const width = (info: number): number => (info >> 1) & 0x3;
const joins = (info: number): boolean => (info & 1) !== 0;

// Simula el bucle de print() de InputHandler de xterm para calcular cuántas
// celdas ocupa una secuencia en el búfer (un carácter unido con shouldJoin no
// avanza el cursor; los anchos 2 ocupan la celda + un stub de ancho 0).
function cells(seq: string): number {
  let x = 0;
  let preceding = 0;
  for (const ch of seq) {
    const info = p.charProperties(ch.codePointAt(0)!, preceding);
    const chWidth = width(info);
    const shouldJoin = joins(info);
    const oldWidth = shouldJoin ? width(preceding) : 0;
    preceding = info;
    x += shouldJoin && x > 0 ? chWidth - oldWidth : chWidth;
  }
  return x;
}

test('la versión registrada es estable (la usa tab.ts al registrar el proveedor)', () => {
  assert.equal(UNICODE_EMOJI_VERSION, '15.0-emoji');
  assert.equal(p.version, UNICODE_EMOJI_VERSION);
});

test('ASCII y controles conservan el comportamiento de UnicodeV6', () => {
  assert.equal(p.wcwidth(0x00), 0);   // NUL
  assert.equal(p.wcwidth(0x0a), 0);   // LF
  assert.equal(p.wcwidth(0x1b), 0);   // ESC
  assert.equal(p.wcwidth(0x20), 1);   // espacio
  assert.equal(p.wcwidth(0x41), 1);   // A
  assert.equal(p.wcwidth(0x7e), 1);   // ~
  assert.equal(p.wcwidth(0x7f), 0);   // DEL
  assert.equal(p.wcwidth(0x9f), 0);   // C1
  assert.equal(p.wcwidth(0xa0), 1);   // NBSP
});

test('escrituras de ancho doble (CJK, hangul, kana) miden 2', () => {
  assert.equal(p.wcwidth(0x1100), 2); // jamo inicial hangul
  assert.equal(p.wcwidth(0x3000), 2); // espacio ideográfico
  assert.equal(p.wcwidth(0x4e2d), 2); // 中
  assert.equal(p.wcwidth(0xac00), 2); // 가
  assert.equal(p.wcwidth(0x3042), 2); // あ
});

test('emojis con presentación emoji miden 2 (el bug principal reportado)', () => {
  assert.equal(p.wcwidth(0x1f600), 2); // 😀 cara sonriente
  assert.equal(p.wcwidth(0x1f389), 2); // 🎉 fiesta
  assert.equal(p.wcwidth(0x1f9e0), 2); // 🧠 cerebro (Unicode 12)
  assert.equal(p.wcwidth(0x1fa75), 2); // 🩵 corazón claro (Unicode 15)
  assert.equal(p.wcwidth(0x2705), 2);  // ✅ check (BMP, W oficial)
  assert.equal(p.wcwidth(0x231a), 2);  // ⌚ reloj (BMP, W oficial)
});

test('emojis de presentación por texto del BMP (U+2300-U+27BF) miden 2', () => {
  assert.equal(p.wcwidth(0x2764), 2); // ❤ corazón
  assert.equal(p.wcwidth(0x26a0), 2); // ⚠ aviso
  assert.equal(p.wcwidth(0x2708), 2); // ✈ avión
  assert.equal(p.wcwidth(0x2328), 2); // ⌨ teclado
});

test('emojis de presentación por texto del SMP miden 2 (sin glifo en fuentes de texto)', () => {
  assert.equal(p.wcwidth(0x1f5fa), 2); // 🗺 mapa
  assert.equal(p.wcwidth(0x1f321), 2); // 🌡 termómetro
  assert.equal(p.wcwidth(0x1f3f3), 2); // 🏳 bandera blanca
  assert.equal(p.wcwidth(0x1f441), 2); // 👁 ojo
  assert.equal(p.wcwidth(0x1f6e0), 2); // 🛠 herramientas
  assert.equal(p.wcwidth(0x1f3cb), 2); // 🏋️ levantamiento de pesas
});

test('símbolos de uso textual común conservan ancho 1', () => {
  assert.equal(p.wcwidth(0x0023), 1); // # (Emoji=Yes pero dígito keycap)
  assert.equal(p.wcwidth(0x0035), 1); // 5
  assert.equal(p.wcwidth(0x00a9), 1); // ©
  assert.equal(p.wcwidth(0x2122), 1); // ™
  assert.equal(p.wcwidth(0x2139), 1); // ℹ
  assert.equal(p.wcwidth(0x2192), 1); // → flecha
  assert.equal(p.wcwidth(0x2194), 1); // ↔ (Emoji=Yes, pero uso textual común)
  assert.equal(p.wcwidth(0x2605), 1); // ★ estrella
});

test('combinantes y modificadores miden 0 para unirse a la celda anterior', () => {
  assert.equal(p.wcwidth(0x0301), 0); // acute combining
  assert.equal(p.wcwidth(0x200b), 0); // ZWSP
  assert.equal(p.wcwidth(0x200d), 0); // ZWJ
  assert.equal(p.wcwidth(0xfe0f), 0); // VS16
  assert.equal(p.wcwidth(0x1f3fb), 0); // tono de piel claro
  assert.equal(p.wcwidth(0x1f3fd), 0); // tono de piel medio
  assert.equal(p.wcwidth(0x1f3ff), 0); // tono de piel oscuro
  assert.equal(p.wcwidth(0xe0020), 0); // tag de subdivisión
});

test('indicadores regionales miden 1 cada uno (el par forma la bandera de 2)', () => {
  assert.equal(p.wcwidth(0x1f1e6), 1); // RI A
  assert.equal(p.wcwidth(0x1f1ff), 1); // RI Z
});

test('escrituras antiguas y expansiones CJK del plano alto miden 2', () => {
  assert.equal(p.wcwidth(0x17000), 2); // tangut
  assert.equal(p.wcwidth(0x18d00), 2); // tangut supplement
  assert.equal(p.wcwidth(0x1b000), 2); // kana supplement
  assert.equal(p.wcwidth(0x20000), 2); // CJK ext B
  assert.equal(p.wcwidth(0x30000), 2); // CJK ext G
});

test('códigos de punto sin datos modernos caen al ancho 1 (como UnicodeV6)', () => {
  assert.equal(p.wcwidth(0x1fffd), 1);   // sin asignar en el SMP
  assert.equal(p.wcwidth(0x2fffd), 2);   // límite de la regla CJK ext
  assert.equal(p.wcwidth(0x3fffd), 2);   // límite de la regla CJK ext
  assert.equal(p.wcwidth(0x40000), 1);   // fuera de las expansiones CJK
  assert.equal(p.wcwidth(0xf0000), 1);   // uso privado plano 15
  assert.equal(p.wcwidth(0x10fffd), 1);  // uso privado plano 16
});

test('charProperties codifica ancho y shouldJoin como UnicodeV6 (state=0)', () => {
  // estado (24 bits, 0) | ancho (2 bits) | shouldJoin (1 bit)
  assert.equal(p.charProperties(0x41, 0), 2);        // 'A': ancho 1, sin unir
  assert.equal(p.charProperties(0x2764, 0), 4);     // ❤: ancho 2, sin unir
  assert.equal(p.charProperties(0x1f600, 0), 4);    // 😀: ancho 2, sin unir
  // VS16 tras ❤: se une y «hereda» el ancho 2 de la celda anterior.
  assert.equal(p.charProperties(0xfe0f, 4), 5);     // (2 << 1) | 1
  // ZWJ tras un emoji de ancho 2: se une, hereda ancho 2.
  assert.equal(p.charProperties(0x200d, 4), 5);
  // Tonos de piel tras emoji base: se une, hereda ancho 2.
  assert.equal(p.charProperties(0x1f3fd, 4), 5);
  // Cada componente de una secuencia ZWJ reestablece su ancho propio.
  assert.equal(p.charProperties(0x1f469, 5), 4);
  // Combinante tras carácter estrecho: se une sin cambiar el ancho 1.
  assert.equal(p.charProperties(0x0301, 2), 3);     // (1 << 1) | 1
  // Combinante al inicio de línea (preceding=0): no se une.
  assert.equal(p.charProperties(0xfe0f, 0), 0);
});

test('secuencias ocupan las celdas esperadas en el búfer (simulación de InputHandler)', () => {
  assert.equal(cells('A'), 1);
  assert.equal(cells('中'), 2);
  assert.equal(cells('\u{1f600}'), 2);            // 😀 sola
  assert.equal(cells('\u2764'), 2);               // ❤ sola
  assert.equal(cells('\u2764\ufe0f'), 2);         // ❤ + VS16: una figura de 2
  assert.equal(cells('\u26a0\ufe0f'), 2);         // ⚠ + VS16: una figura de 2
  assert.equal(cells('\u{1f44d}\u{1f3fd}'), 2);   // 👍🏽 pulgar + tono: 2 + 0
  assert.equal(cells('\u{1f1ea}\u{1f1f8}'), 2);   // bandera España: 1 + 1
  assert.equal(cells('\u{1f5fa}\ufe0f'), 2);      // 🗺 + VS16: una figura de 2
  // Bandera arcoíris: 🏳(2) + VS16(0) + ZWJ(0) + 🌈(2) = 4.
  assert.equal(cells('\u{1f3f3}\ufe0f\u200d\u{1f308}'), 4);
  // Limitación conocida y aceptada: xterm mide carácter a carácter, las
  // secuencias ZWJ ocupan la suma de componentes (sin solaparse ni recortarse).
  // Familia: 👨(2) + ZWJ(0) + 👩(2) + ZWJ(0) + 👧(2) = 6.
  assert.equal(cells('\u{1f468}\u200d\u{1f469}\u200d\u{1f467}'), 6);
  // Edge case documentado: los keycaps (dígito + VS16 + U+20E3) miden el
  // ancho del dígito base (1); no se pueden arreglar con una tabla por código.
  assert.equal(cells('\u0031\ufe0f\u20e3'), 1);   // 1️⃣
  // Acento latino: se une a la vocal sin gastar celda.
  assert.equal(cells('a\u0301'), 1);
});