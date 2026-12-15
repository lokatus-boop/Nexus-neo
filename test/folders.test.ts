// Gestión de carpetas de sesiones: normalización de rutas y renombrar/mover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/store';
import { normalizeFolderPath, folderBase, folderParent, isInside } from '../src/shared/folders';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

const ses = (id: string, name: string, folder: string) => ({ id, name, folder, kind: 'ssh' as const, host: `${name}.ejemplo.com` });

test('Carpetas: normaliza rutas al guardar (barras redundantes, espacios, «..»)', async () => {
  const store = new Store(tmp('nexus-folders-'));
  const s = await store.saveSession(ses('a', 'Router', '  /Red//Switches/  '));
  assert.equal(s.folder, 'Red/Switches');
  await store.addSessions([ses('b', 'Ruta mala', 'Red/../../etc')]);
  assert.equal((await store.getSession('b'))!.folder, 'Red/etc');
  const root = await store.saveSession(ses('c', 'Suelta', ''));
  assert.equal(root.folder, '');
});

test('Carpetas: renombrar arrastra la subestructura y respeta los prefijos', async () => {
  const store = new Store(tmp('nexus-folders-'));
  await store.addSessions([
    ses('a', 'Router', 'Red'),
    ses('b', 'Switch', 'Red/Switches'),
    ses('c', 'Profundo', 'Red/Switches/CORE'),
    ses('d', 'Vecina', 'Red-2'), // prefijo parecido: no debe tocarse
    ses('e', 'Suelta', ''),
  ]);
  let notified = 0;
  store.onChange = () => notified++;
  const moved = await store.renameFolder('Red', 'Infra');
  assert.equal(moved, 3);
  assert.equal(notified, 1);
  const folders = Object.fromEntries((await store.listSessions()).map((s) => [s.id, s.folder]));
  assert.deepEqual(folders, { a: 'Infra', b: 'Infra/Switches', c: 'Infra/Switches/CORE', d: 'Red-2', e: '' });
});

test('Carpetas: mover dentro de otra y a la raíz', async () => {
  const store = new Store(tmp('nexus-folders-'));
  await store.addSessions([ses('a', 'Switch', 'Red/Switches'), ses('b', 'CORE', 'Red/Switches/CORE'), ses('c', 'Router', 'Red')]);
  assert.equal(await store.renameFolder('Red/Switches', 'Datacenter/Switches'), 2);
  assert.equal((await store.getSession('a'))!.folder, 'Datacenter/Switches');
  assert.equal((await store.getSession('b'))!.folder, 'Datacenter/Switches/CORE');
  // A la raíz: la carpeta conserva su nombre.
  assert.equal(await store.renameFolder('Datacenter/Switches', 'Switches'), 2);
  assert.equal((await store.getSession('a'))!.folder, 'Switches');
  assert.equal((await store.getSession('b'))!.folder, 'Switches/CORE');
  assert.equal((await store.getSession('c'))!.folder, 'Red');
});

test('Carpetas: rechaza moverse dentro de sí misma y orígenes inválidos', async () => {
  const store = new Store(tmp('nexus-folders-'));
  await store.addSessions([ses('a', 'Router', 'Red'), ses('b', 'Switch', 'Red/Switches')]);
  await assert.rejects(() => store.renameFolder('Red', 'Red/Almacen'), /dentro de sí misma/);
  await assert.rejects(() => store.renameFolder('Red/Switches', 'Red/Switches/profundo'), /dentro de sí misma/);
  await assert.rejects(() => store.renameFolder('', 'Otra'), /origen no es válida/);
  // Renombrar a la misma ruta no cambia nada y no notifica.
  let notified = 0;
  store.onChange = () => notified++;
  assert.equal(await store.renameFolder('Red', ' Red '), 0);
  assert.equal(notified, 0);
  // Las sesiones siguen intactas tras los intentos fallidos.
  assert.equal((await store.getSession('a'))!.folder, 'Red');
  assert.equal((await store.getSession('b'))!.folder, 'Red/Switches');
});

test('Carpetas: renombrar sin sesiones no toca nada', async () => {
  const store = new Store(tmp('nexus-folders-'));
  await store.addSessions([ses('a', 'Router', 'Red')]);
  assert.equal(await store.renameFolder('Vacia', 'Otra'), 0);
  assert.equal((await store.listSessions()).length, 1);
});

test('Carpetas: utilidades de ruta', () => {
  assert.equal(normalizeFolderPath('  /Producción//Web/  '), 'Producción/Web');
  assert.equal(normalizeFolderPath(undefined), '');
  assert.equal(folderBase('Red/Switches'), 'Switches');
  assert.equal(folderBase('Red'), 'Red');
  assert.equal(folderBase(''), '');
  assert.equal(folderParent('Red/Switches'), 'Red');
  assert.equal(folderParent('Red'), '');
  assert.equal(isInside('Red/Switches/CORE', 'Red'), true);
  assert.equal(isInside('Red', 'Red'), true);
  assert.equal(isInside('Red-2', 'Red'), false);
  assert.equal(isInside('', 'Red'), false);
  assert.equal(isInside('Cualquiera', ''), true);
});
