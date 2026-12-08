/** More deletes than this in one batch are held until the user confirms them. */
export const MASS_DELETE_THRESHOLD = 20;

/**
 * Holds a large batch of deletes instead of applying it. A wiped or replaced
 * vault folder, or a broken device, looks like the user deleting every note;
 * applying that would delete the notes on every device.
 */
export class DeleteGuard {
  private held = new Set<string>();

  constructor(private readonly threshold = MASS_DELETE_THRESHOLD) {}

  /** Splits a batch into deletes to apply now and deletes to hold. */
  offer(paths: Iterable<string>): { allowed: string[]; held: string[]; newlyHeld: boolean } {
    const batch = [...new Set(paths)];
    const wasHolding = this.held.size > 0;
    // While a batch is held, later deletes join it, so a mass delete is never applied in parts.
    if (wasHolding || batch.length > this.threshold) {
      for (const path of batch) this.held.add(path);
      return { allowed: [], held: batch, newlyHeld: !wasHolding && batch.length > 0 };
    }
    return { allowed: batch, held: [], newlyHeld: false };
  }

  isHeld(path: string): boolean {
    return this.held.has(path);
  }

  get size(): number {
    return this.held.size;
  }

  /** Returns and clears the held deletes. */
  release(): string[] {
    const paths = [...this.held];
    this.held.clear();
    return paths;
  }
}
