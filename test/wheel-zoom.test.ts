// Tests del acumulador de zoom con Ctrl+rueda (src/renderer/wheel-zoom.ts).
// Módulo puro (sin DOM): se importa directamente.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WheelZoomAccumulator } from '../src/renderer/wheel-zoom';

test('un clic de rueda (±120 px) emite un paso', () => {
  const a = new WheelZoomAccumulator();
  assert.equal(a.feed(120, 0), 1);
  assert.equal(a.feed(-120, 0), -1);
});

test('deltas pequeños se acumulan hasta el umbral', () => {
  const a = new WheelZoomAccumulator();
  assert.equal(a.feed(30, 0), 0);
  assert.equal(a.feed(30, 0), 0);
  assert.equal(a.feed(45, 0), 1); // 105 px acumulados
  assert.equal(a.feed(0, 0), 0);
});

test('deltaMode 1 (líneas) y 2 (páginas) se normalizan', () => {
  const a = new WheelZoomAccumulator();
  assert.equal(a.feed(3, 1), 1); // 3 líneas × 40 = 120 px → 1 paso
  const b = new WheelZoomAccumulator();
  assert.equal(b.feed(-1, 2), -4); // −1 página × 400 px → 4 pasos
});

test('scrolled rápido emite varios pasos y conserva el resto', () => {
  const a = new WheelZoomAccumulator();
  assert.equal(a.feed(350, 0), 3); // resto 50 px
  assert.equal(a.feed(50, 0), 1); // 50 + 50 = 100
});

test('direcciones mixtas: el resto negativo se conserva', () => {
  const a = new WheelZoomAccumulator();
  assert.equal(a.feed(-150, 0), -1); // resto −50
  assert.equal(a.feed(40, 0), 0); // −10
  assert.equal(a.feed(70, 0), 0); // 60
  assert.equal(a.feed(50, 0), 1); // 110 → 1 paso, resto 10
});

test('reset descarta la acumulación', () => {
  const a = new WheelZoomAccumulator();
  a.feed(60, 0);
  a.reset();
  assert.equal(a.feed(60, 0), 0);
});