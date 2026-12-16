// Acumulador para el zoom con Ctrl+rueda: normaliza el deltaMode del evento
// (píxeles, líneas o páginas) y emite pasos de tamaño de fuente para que el
// comportamiento sea consistente entre ratones con distinta resolución y
// trackpads (que envían deltas pequeños y muy frecuentes).
export class WheelZoomAccumulator {
  private acc = 0;

  constructor(private readonly threshold = 100) {}

  /**
   * Suma un delta de rueda y devuelve cuántos pasos de zoom aplicar
   * (positivo agranda, negativo reduce); 0 si aún no se acumula lo suficiente.
   * El resto por debajo del umbral se conserva para el evento siguiente.
   */
  feed(deltaY: number, deltaMode: number): number {
    const px = deltaMode === 1 ? deltaY * 40 : deltaMode === 2 ? deltaY * 400 : deltaY;
    this.acc += px;
    const steps = Math.trunc(this.acc / this.threshold);
    if (steps === 0) return 0; // evita devolver −0 (trunc de fracciones negativas)
    this.acc -= steps * this.threshold;
    return steps;
  }

  /** Descarta la acumulación (p. ej. al salir el puntero del terminal). */
  reset(): void {
    this.acc = 0;
  }
}