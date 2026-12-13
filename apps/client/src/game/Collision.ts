/**
 * Client physics re-exports the shared implementation in packages/shared/src/physics.ts
 * so the offline simulation and the authoritative server resolve movement, LOS and
 * hits with byte-for-byte identical rules.
 */
export * from '@shared/physics.js';
