/**
 * The sync decision for one note. Pure: no I/O, no clocks. File modification
 * times are never used, because device clocks differ and tools rewrite them.
 *
 * The base is the version of the note that this device and the server last
 * agreed on. "Changed" means changed since the base, judged by content hash,
 * not by revision number (an embedding-only update can change the revision).
 */

export interface LocalState {
  exists: boolean;
  /** SHA-256 of the content; empty when the file does not exist. */
  hash: string;
}

export interface BaseState {
  /** Server revision of the base. 0 when unknown (for example after a local rename). */
  revision: number;
  hash: string;
  deleted: boolean;
  /** Set when this device renamed the file away from this path and the server does not know yet. */
  renamedTo?: string;
}

export interface RemoteState {
  revision: number;
  hash: string;
  deleted: boolean;
  renamedTo: string | null;
}

export type Decision =
  /** Nothing to do. */
  | { kind: "none" }
  /** Both sides agree: record the remote row as the new base. */
  | { kind: "adopt" }
  /** No row and no file any more: drop the base record. */
  | { kind: "forget" }
  /** Write the local content to the server, expecting the given revision (null: create). */
  | { kind: "push"; expected: number | null }
  /** Write a tombstone to the server, expecting the given revision. */
  | { kind: "pushDelete"; expected: number }
  /** Apply the remote row to the local file (create, modify, delete or rename). */
  | { kind: "pull" }
  /** Both sides edited a live note: three-way merge against the base. */
  | { kind: "merge" }
  /** Both sides differ and no base is known: look for the local content in the server history. */
  | { kind: "lookupBase" }
  /** Both sides differ and no common version exists: keep local, save remote as a conflict copy. */
  | { kind: "conflict" }
  /** This device edited a note that another device renamed: move the edit to the new path. */
  | { kind: "followRename"; target: string }
  /** This device renamed a note that another device edited: merge the edit into the new path. */
  | { kind: "mergeIntoRename"; target: string };

export interface DecideOptions {
  /** True after a history lookup found no version with the local hash. */
  baseLookupDone?: boolean;
}

export function decide(
  local: LocalState,
  base: BaseState | undefined,
  remote: RemoteState | undefined,
  options: DecideOptions = {},
): Decision {
  if (!remote) {
    if (local.exists) return { kind: "push", expected: null };
    return base ? { kind: "forget" } : { kind: "none" };
  }

  const remoteLive = !remote.deleted;

  // Same content on both sides. Also covers a crash between a server write
  // and saving the new base.
  if (local.exists && remoteLive && local.hash === remote.hash) {
    return isBaseOf(base, remote) ? { kind: "none" } : { kind: "adopt" };
  }
  // Deleted on both sides (a local rename target is pushed as its own note).
  if (!local.exists && !remoteLive) {
    return isBaseOf(base, remote) ? { kind: "none" } : { kind: "adopt" };
  }

  if (!base) {
    if (!local.exists) return { kind: "pull" };
    if (!options.baseLookupDone) return { kind: "lookupBase" };
    // Edit beats delete: a local note with no known history is never removed.
    return remoteLive ? { kind: "conflict" } : { kind: "push", expected: remote.revision };
  }

  const localChanged = local.exists ? base.deleted || local.hash !== base.hash : !base.deleted;
  const remoteChanged = remote.deleted !== base.deleted || (remoteLive && remote.hash !== base.hash);

  if (!localChanged && !remoteChanged) {
    return remote.revision === base.revision ? { kind: "none" } : { kind: "adopt" };
  }
  if (localChanged && !remoteChanged) {
    return local.exists ? { kind: "push", expected: remote.revision } : { kind: "pushDelete", expected: remote.revision };
  }
  if (!localChanged && remoteChanged) {
    return { kind: "pull" };
  }

  // Both sides changed.
  if (local.exists && remoteLive) {
    // A note deleted and created again on both sides has no common text.
    return base.deleted ? { kind: "conflict" } : { kind: "merge" };
  }
  if (local.exists && !remoteLive) {
    if (remote.renamedTo) return { kind: "followRename", target: remote.renamedTo };
    return { kind: "push", expected: remote.revision };
  }
  // Local file is gone and the remote note was edited.
  if (base.renamedTo) return { kind: "mergeIntoRename", target: base.renamedTo };
  // Edit beats delete: bring the note back.
  return { kind: "pull" };
}

function isBaseOf(base: BaseState | undefined, remote: RemoteState): boolean {
  return Boolean(
    base && !base.renamedTo && base.revision === remote.revision && base.deleted === remote.deleted && base.hash === remote.hash,
  );
}
