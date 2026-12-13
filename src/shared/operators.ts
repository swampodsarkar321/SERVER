import type { OperatorDef, OperatorId } from './types.js';

/** Operators — no pay-to-win: abilities are utility with explicit counterplay and cooldowns. */
export const OPERATORS: Record<OperatorId, OperatorDef> = {
  BREACHER: {
    id: 'BREACHER', callsign: 'BREACHER', role: 'Entry / Assault Support',
    description: 'Front-line entry specialist. Forces doors and breach points open with a shaped charge.',
    abilityName: 'SHAPED BREACH CHARGE',
    abilityDescription: 'Press Q near a marked breach panel or security door: blows it open, stuns enemies within 4m for 1.5s. Very loud — defenders will hear you coming.',
    cooldownSeconds: 40, color: '#ff7a1a',
  },
  SENTINEL: {
    id: 'SENTINEL', callsign: 'SENTINEL', role: 'Defence / Area Denial',
    description: 'Defensive anchor. Deploys a temporary directional energy barrier that blocks bullets.',
    abilityName: 'AEGIS BARRIER',
    abilityDescription: 'Press Q to deploy a translucent ballistic barrier in front of you for 18 seconds. It has 300 integrity and cannot be placed through walls.',
    cooldownSeconds: 45, color: '#4da3ff',
  },
  SCOUT: {
    id: 'SCOUT', callsign: 'SCOUT', role: 'Intelligence / Recon',
    description: 'Recon specialist. Deploys a motion sensor that pings enemy movement in a limited area (never exact positions).',
    abilityName: 'MOTION SENSOR',
    abilityDescription: 'Press Q to deploy a sensor puck for 25 seconds. Enemy movement within 9m triggers an area ping for your team. The puck can be shot.',
    cooldownSeconds: 40, color: '#39d98a',
  },
};

export const OPERATOR_LIST: OperatorDef[] = [OPERATORS.BREACHER, OPERATORS.SENTINEL, OPERATORS.SCOUT];
