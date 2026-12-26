export const SCENARIOS = [
  'success',
  'failed',
  'late-callback',
  'duplicate-callback',
  'early-callback',
  'no-callback',
  'stuck',
] as const;

export type Scenario = (typeof SCENARIOS)[number];

export function isScenario(value: unknown): value is Scenario {
  return (SCENARIOS as readonly unknown[]).includes(value);
}

/** 237670000001 is scenario 1, 237670000007 is scenario 7. */
export function scenarioForPhone(phone: string | undefined): Scenario | undefined {
  const match = /^23767000000([1-7])$/.exec(phone ?? '');
  return match ? SCENARIOS[Number(match[1]) - 1] : undefined;
}

export interface Choice {
  scenario: Scenario;
  failureReason?: string | undefined;
}

/** Holds the default and one-time scenarios, and applies the selection order. */
export class ScenarioPicker {
  default: Scenario = 'success';
  next: Choice | undefined;
  failureReason: string | undefined;

  pick(header: Scenario | undefined, phone: string | undefined): Choice {
    const explicit = header ?? scenarioForPhone(phone);
    if (explicit) return { scenario: explicit, failureReason: this.failureReason };
    if (this.next) {
      const next = this.next;
      this.next = undefined;
      return { ...next, failureReason: next.failureReason ?? this.failureReason };
    }
    return { scenario: this.default, failureReason: this.failureReason };
  }
}
