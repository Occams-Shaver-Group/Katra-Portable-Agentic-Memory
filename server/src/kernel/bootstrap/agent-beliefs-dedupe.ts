/**
 * agent_beliefs dedupe migration (ITER-4) — kernel module.
 *
 * Moved out of the processing self-model service so the boot migrations can
 * run it without a `database -> processing` upward import.
 * Depends only on the kernel self-model collection contract + mongodb types.
 */
import type { Db, Collection } from 'mongodb';
import {
  AGENT_BELIEFS_UNIQUE_INDEX,
  AGENT_BELIEFS_UNIQUE_KEYS,
  SELF_MODEL_COLLECTIONS,
} from './self-model-collections.js';

/** What one run of `dedupeAgentBeliefs()` did (and removed). */
export interface BeliefDedupeResult {
  /** Distinct `{user_id, entity_name, proposition}` key groups seen. */
  groups_scanned: number;
  /** Groups holding more than one document. */
  duplicate_groups: number;
  /** Documents beyond the winner inside those groups. */
  duplicates_found: number;
  /** Documents actually deleted by this run. */
  documents_removed: number;
  /** Groups this run removed at least one document from. */
  groups_touched: number;
  /** Duplicate documents skipped because they carry no `_id` (never expected). */
  documents_without_id: number;
  index_name: string;
  /** True when *this* run created the unique index. */
  index_created: boolean;
  /**
   * True when a same-named index that did NOT enforce the unique key (wrong key
   * or not unique), or an identically-keyed unique index under another name, was
   * dropped before the declared one was created.
   */
  index_replaced: boolean;
  /** True when the unique index is in place after the run. */
  index_present: boolean;
  errors: string[];
}

// ── agent_beliefs dedupe migration ─────────────────────────────────────
// Beliefs became identity-scoped, so `agent_beliefs` gains the unique key
// `{user_id, entity_name, proposition}`. Older deployments can hold several
// rows for one key (the legacy write path was entity-keyed and hardcoded
// identity-less `user_id` value `default`), and a unique index cannot be built over them. This
// migration counts the duplicates, collapses each key group deterministically
// (highest confidence, then newest last_updated, then lowest `_id`), reports
// how many documents it removed and how many groups it touched, and creates
// the index only afterwards. Running it again is a no-op: it reports zeros and
// writes nothing.

function beliefGroupKey(doc: any): string {
  const normalize = (value: unknown): string | null =>
    value === undefined || value === null ? null : String(value);
  return JSON.stringify([
    normalize(doc?.user_id),
    normalize(doc?.entity_name),
    normalize(doc?.proposition),
  ]);
}

function beliefConfidence(doc: any): number {
  const value = Number(doc?.confidence);
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function beliefUpdatedAt(doc: any): number {
  const raw = doc?.last_updated;
  const value = raw instanceof Date ? raw.getTime() : Date.parse(String(raw ?? ''));
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/** Remove user belief content (user_id/entity/proposition) from a log/error string. */
function redactBeliefContent(message: string, doc: any): string {
  let out = String(message);
  for (const value of [doc?.user_id, doc?.entity_name, doc?.proposition]) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.length === 0) continue;
    out = out.split(text).join('[redacted]');
  }
  return out;
}

function docIdString(id: unknown): string {
  if (id === undefined || id === null) return '';
  if (typeof id === 'string') return id;
  const hexable = id as { toHexString?: () => string };
  if (typeof hexable.toHexString === 'function') return hexable.toHexString();
  return String(id);
}

/** Highest confidence, then newest `last_updated`, then lowest `_id`. */
function isBetterBelief(candidate: any, incumbent: any): boolean {
  const candidateConfidence = beliefConfidence(candidate);
  const incumbentConfidence = beliefConfidence(incumbent);
  if (candidateConfidence !== incumbentConfidence) return candidateConfidence > incumbentConfidence;

  const candidateUpdated = beliefUpdatedAt(candidate);
  const incumbentUpdated = beliefUpdatedAt(incumbent);
  if (candidateUpdated !== incumbentUpdated) return candidateUpdated > incumbentUpdated;

  return docIdString(candidate?._id) < docIdString(incumbent?._id);
}

function pickBeliefWinner(group: any[]): any {
  let winner = group[0];
  for (const doc of group.slice(1)) {
    if (isBetterBelief(doc, winner)) winner = doc;
  }
  return winner;
}

/** Exact, order-sensitive comparison of a listed index key against the expected one. */
function sameIndexKey(actual: unknown, expected: Record<string, number>): boolean {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const actualEntries = Object.entries(actual as Record<string, unknown>);
  const expectedEntries = Object.entries(expected);
  return (
    actualEntries.length === expectedEntries.length &&
    expectedEntries.every(
      ([field, direction], position) =>
        actualEntries[position]?.[0] === field && actualEntries[position]?.[1] === direction,
    )
  );
}

/**
 * What the collection's index listing says about the unique belief key.
 *
 *   - `present`    — an index carries the declared name, `unique: true` and
 *                    exactly the key `{user_id, entity_name, proposition}`;
 *   - `replace`    — an index with that NAME does not enforce the constraint
 *                    (wrong key or not unique), or an identically-keyed unique
 *                    index exists under a DIFFERENT name. Either way nothing
 *                    enforcing the declared key is in place, so the migration
 *                    must drop it by name and create the real one;
 *   - `absent`     — nothing matching; create the declared index;
 *   - `unlistable` — the store cannot list indexes; let `createIndex` decide.
 *
 * Presence is STRUCTURAL: a name is a label, not a constraint. Treating the
 * name alone as proof of the index is what let a non-unique look-alike pass as
 * present and left duplicate beliefs insertable.
 */
type BeliefUniqueIndexState =
  | { kind: 'present' }
  | { kind: 'replace'; name: string; reason: string }
  | { kind: 'absent' }
  | { kind: 'unlistable' };

async function classifyBeliefUniqueIndex(collection: Collection): Promise<BeliefUniqueIndexState> {
  const list = (collection as unknown as { indexes?: () => Promise<any[]> }).indexes;
  if (typeof list !== 'function') return { kind: 'unlistable' };

  let indexes: any[];
  try {
    const listed = await list.call(collection);
    if (!Array.isArray(listed)) return { kind: 'unlistable' };
    indexes = listed;
  } catch {
    // No listing support (or no collection yet) — let `createIndex` decide.
    return { kind: 'unlistable' };
  }

  const named = indexes.find((index) => index?.name === AGENT_BELIEFS_UNIQUE_INDEX);
  if (named) {
    if (named.unique === true && sameIndexKey(named.key, AGENT_BELIEFS_UNIQUE_KEYS)) {
      return { kind: 'present' };
    }
    return {
      kind: 'replace',
      name: AGENT_BELIEFS_UNIQUE_INDEX,
      reason:
        `index ${AGENT_BELIEFS_UNIQUE_INDEX} exists but does not enforce it ` +
        `(unique: ${named.unique === true}, key: ${JSON.stringify(named.key)})`,
    };
  }

  // An identically-keyed unique index under another name enforces the
  // constraint, but not under the declared name — and MongoDB refuses to build
  // a second index with the same key spec. Index initialisation would drop it
  // anyway, so it is replaced here too, explicitly rather than silently.
  const equivalent = indexes.find(
    (index) => index?.unique === true && sameIndexKey(index.key, AGENT_BELIEFS_UNIQUE_KEYS),
  );
  if (equivalent) {
    return {
      kind: 'replace',
      name: String(equivalent.name),
      reason: `index ${String(equivalent.name)} enforces the unique key under another name`,
    };
  }

  return { kind: 'absent' };
}

/** Drop one index by name; the store must support it (the listing just showed it). */
async function dropBeliefIndex(collection: Collection, name: string): Promise<void> {
  const drop = (collection as unknown as { dropIndex?: (name: string) => Promise<unknown> })
    .dropIndex;
  if (typeof drop !== 'function') {
    throw new Error(`the store cannot drop index ${name} (no dropIndex)`);
  }
  await drop.call(collection, name);
}

/**
 * Collapse duplicate `{user_id, entity_name, proposition}` rows in
 * `agent_beliefs` and create the unique index that keeps them from coming back.
 *
 * Idempotent and logged: the counts are both logged and returned, deletions
 * are reported per run, and the unique index is created only after the
 * collapse. Rows that carry the legacy identity-less `user_id` value are never
 * re-attributed — only exact-duplicate keys are collapsed (a lone legacy row
 * is kept as it is).
 *
 * The index step is structural: an index is only accepted as in place when it
 * carries the declared name AND is unique AND is keyed exactly on
 * `{user_id, entity_name, proposition}`. A same-named index that does not
 * enforce the constraint is reported (`index_replaced`, plus a log line) and
 * replaced — accepting it as present would leave duplicates insertable.
 */
export async function dedupeAgentBeliefs(
  db: Db,
  log: (message: string) => void = console.log,
): Promise<BeliefDedupeResult> {
  const collection = db.collection(SELF_MODEL_COLLECTIONS.agentBeliefs);
  const emit = (message: string): void => {
    try {
      log(message);
    } catch {
      /* logging must never break the migration */
    }
  };

  const result: BeliefDedupeResult = {
    groups_scanned: 0,
    duplicate_groups: 0,
    duplicates_found: 0,
    documents_removed: 0,
    groups_touched: 0,
    documents_without_id: 0,
    index_name: AGENT_BELIEFS_UNIQUE_INDEX,
    index_created: false,
    index_replaced: false,
    index_present: false,
    errors: [],
  };

  try {
    const docs = await collection
      .find({}, {
        projection: {
          _id: 1,
          user_id: 1,
          entity_name: 1,
          proposition: 1,
          confidence: 1,
          last_updated: 1,
          source: 1,
        },
      })
      .toArray();

    const groups = new Map<string, any[]>();
    for (const doc of docs) {
      const key = beliefGroupKey(doc);
      const group = groups.get(key);
      if (group) {
        group.push(doc);
      } else {
        groups.set(key, [doc]);
      }
    }
    result.groups_scanned = groups.size;

    let groupNumber = 0;
    for (const group of groups.values()) {
      groupNumber += 1;
      if (group.length < 2) continue;

      result.duplicate_groups += 1;
      result.duplicates_found += group.length - 1;

      const winner = pickBeliefWinner(group);
      const loserIds: any[] = [];
      for (const doc of group) {
        if (doc === winner) continue;
        if (doc?._id === undefined || doc?._id === null) {
          result.documents_without_id += 1;
          continue;
        }
        loserIds.push(doc._id);
      }
      if (loserIds.length === 0) continue;

      const groupLabel = `group #${groupNumber}`;
      try {
        const deletion = await collection.deleteMany({ _id: { $in: loserIds } });
        const deleted =
          typeof deletion?.deletedCount === 'number' ? deletion.deletedCount : loserIds.length;
        result.documents_removed += deleted;
        result.groups_touched += 1;
        emit(
          `🧠 agent_beliefs dedupe: kept the highest-confidence row of ${groupLabel} ` +
            `(confidence ${beliefConfidence(winner)}) and removed ${deleted} duplicate document(s)`,
        );
      } catch (error) {
        const message = redactBeliefContent(
          error instanceof Error ? error.message : String(error),
          winner,
        );
        result.errors.push(`${groupLabel}: ${message}`);
        emit(`❌ agent_beliefs dedupe: could not collapse ${groupLabel}: ${message}`);
      }
    }

    emit(
      `🧠 agent_beliefs dedupe: scanned ${result.groups_scanned} key group(s) — ` +
        `${result.duplicate_groups} duplicate group(s), ${result.duplicates_found} duplicate document(s), ` +
        `removed ${result.documents_removed} document(s) across ${result.groups_touched} group(s)`,
    );
    if (result.documents_without_id > 0) {
      emit(`⚠️ agent_beliefs dedupe: ${result.documents_without_id} duplicate document(s) carry no _id and were left in place`);
    }

    // The index may only be created once nothing can violate it.
    if (result.documents_without_id === 0 && result.errors.length === 0) {
      const state = await classifyBeliefUniqueIndex(collection);
      if (state.kind === 'present') {
        result.index_present = true;
        emit(`✅ agent_beliefs: unique index ${AGENT_BELIEFS_UNIQUE_INDEX} is in place (nothing to create)`);
      } else {
        // A look-alike must not be accepted as the constraint: drop it (by
        // name) and build the declared one, reporting the replacement.
        let blocked = false;
        if (state.kind === 'replace') {
          try {
            await dropBeliefIndex(collection, state.name);
            result.index_replaced = true;
            emit(
              `♻️ agent_beliefs: ${state.reason}; dropped ${state.name} to create ` +
                `${AGENT_BELIEFS_UNIQUE_INDEX} in its place`,
            );
          } catch (error) {
            blocked = true;
            const message = error instanceof Error ? error.message : String(error);
            result.errors.push(`index ${state.name}: ${message}`);
            emit(`❌ agent_beliefs: could not drop ${state.name} before creating ${AGENT_BELIEFS_UNIQUE_INDEX}: ${message}`);
          }
        }
        if (!blocked) {
          try {
            await collection.createIndex({ ...AGENT_BELIEFS_UNIQUE_KEYS }, {
              unique: true,
              name: AGENT_BELIEFS_UNIQUE_INDEX,
              background: true,
            });
            result.index_created = true;
            result.index_present = true;
            emit(
              `✅ agent_beliefs: created unique index ${AGENT_BELIEFS_UNIQUE_INDEX} ` +
                `on {user_id, entity_name, proposition}`,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            result.errors.push(`index ${AGENT_BELIEFS_UNIQUE_INDEX}: ${message}`);
            emit(
              `❌ agent_beliefs: could not create unique index ${AGENT_BELIEFS_UNIQUE_INDEX}: ${message}`,
            );
          }
        }
      }
    } else {
      emit(
        `⚠️ agent_beliefs: unique index ${AGENT_BELIEFS_UNIQUE_INDEX} not attempted — ` +
          `the collapse was incomplete (${result.errors.length} error(s), ${result.documents_without_id} document(s) without _id)`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.errors.push(`scan: ${message}`);
    emit(`❌ agent_beliefs dedupe failed: ${message}`);
  }

  return result;
}
