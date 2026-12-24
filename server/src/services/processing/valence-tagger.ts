/**
 * Valence Tagger — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/affect/valence-tagger.ts`. Re-exported here so existing
 * imports keep working and share a single module instance.
 */
export * from '../../kernel/affect/valence-tagger.js';
