/**
 * @arenax/game-config — balance & map configuration.
 * Canonical data lives in packages/shared (weapons.ts, operators.ts, ranks.ts,
 * mapConfig.ts) so client, server and API read identical values; re-exported
 * here under the game-config package name.
 */
export * from '../../shared/src/weapons.js';
export * from '../../shared/src/operators.js';
export * from '../../shared/src/ranks.js';
export * from '../../shared/src/mapConfig.js';
export * from '../../shared/src/match.js';
