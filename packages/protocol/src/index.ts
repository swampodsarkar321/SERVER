/**
 * @arenax/protocol — wire protocol types & validators.
 * Canonical implementation lives in packages/shared/src/protocol.ts so the client,
 * game server and tests share one source of truth; this package re-exports it
 * under the monorepo's protocol package name for service-level imports.
 */
export * from '../../shared/src/protocol.js';
