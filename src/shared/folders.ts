// Utilidades para las rutas de carpeta de las sesiones («Producción/Web»).
// Se comparten entre el proceso principal (store) y el renderer (árbol lateral).

/**
 * Normaliza una ruta de carpeta: recorta espacios, quita barras redundantes
 * y elimina los segmentos vacíos, «.» y «..» (para que no se pueda escapar
 * de la jerarquía). «  /Red//Web/ » → «Red/Web».
 */
export function normalizeFolderPath(p: string | undefined | null): string {
  return (p || '')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}

/** Último segmento de una ruta («Red/Switches» → «Switches»); «» si la ruta está vacía. */
export function folderBase(p: string): string {
  const segs = p.split('/').filter(Boolean);
  return segs.length ? segs[segs.length - 1] : '';
}

/** Ruta padre («Red/Switches» → «Red»; «Red» → «»). */
export function folderParent(p: string): string {
  const segs = p.split('/').filter(Boolean);
  segs.pop();
  return segs.join('/');
}

/** True si `child` está dentro de `parent` (o es el propio parent). */
export function isInside(child: string, parent: string): boolean {
  if (!parent) return !!child; // todo está dentro de la raíz
  return child === parent || child.startsWith(`${parent}/`);
}
