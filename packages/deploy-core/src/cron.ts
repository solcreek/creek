/**
 * Cron schedules for a project's `scheduled()` handler.
 *
 * Creek fires these itself (dispatch-worker's own cron, once a minute):
 * Cloudflare cron triggers do not reach scripts in a Workers for Platforms
 * namespace. So the syntax is Creek's, and it is standard five-field cron,
 * evaluated in UTC:
 *
 *   minute (0-59)  hour (0-23)  day-of-month (1-31)  month (1-12 or JAN-DEC)
 *   day-of-week (0-7 or SUN-SAT; 0 and 7 are both Sunday)
 *
 * Each field is `*` or a comma list of `n`, `a-b`, with an optional `/step`
 * (`*\/15`, `1-30/5`, `5/10`). Names are case-insensitive. When both
 * day-of-month and day-of-week are restricted (neither starts with `*`), a
 * day matches if either does, as in Vixie cron.
 *
 * Note the day-of-week numbering differs from Cloudflare's (1 = Sunday).
 * Quartz extensions (`L`, `W`, `#`, `?`) are not supported.
 */

export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  dayOfMonthStar: boolean;
  dayOfWeekStar: boolean;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface FieldSpec {
  min: number;
  max: number;
  names?: string[];
  /** Value of names[0]. */
  nameBase?: number;
}

const FIELDS: FieldSpec[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { min: 0, max: 7, names: DAYS, nameBase: 0 },
];

function parseValue(text: string, spec: FieldSpec): number | null {
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n >= spec.min && n <= spec.max ? n : null;
  }
  const index = spec.names?.indexOf(text.toUpperCase()) ?? -1;
  return index >= 0 ? index + (spec.nameBase ?? 0) : null;
}

function parseField(text: string, spec: FieldSpec): Set<number> | null {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    const match = /^([^/]+)(?:\/(\d+))?$/.exec(item);
    if (!match) return null;
    const [, range, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) return null;

    let from: number;
    let to: number;
    if (range === "*") {
      from = spec.min;
      to = spec.max;
    } else {
      const bounds = range.split("-");
      if (bounds.length > 2) return null;
      const first = parseValue(bounds[0], spec);
      if (first === null) return null;
      from = first;
      if (bounds.length === 2) {
        const last = parseValue(bounds[1], spec);
        if (last === null || last < from) return null;
        to = last;
      } else {
        // `5/10` runs from 5 to the end of the range; a bare `5` is just 5.
        to = stepText === undefined ? from : spec.max;
      }
    }
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

/** Parse a cron expression, or null when Creek cannot run it. */
export function parseCron(expression: string): CronSchedule | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((part, i) => parseField(part, FIELDS[i]));
  if (fields.some((f) => f === null)) return null;
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = fields as Set<number>[];
  // 7 is Sunday too.
  if (daysOfWeek.delete(7)) daysOfWeek.add(0);
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayOfMonthStar: parts[2].startsWith("*"),
    dayOfWeekStar: parts[4].startsWith("*"),
  };
}

/** Whether `schedule` fires in the UTC minute containing `time`. */
export function cronMatches(schedule: CronSchedule, time: Date): boolean {
  if (!schedule.minutes.has(time.getUTCMinutes())) return false;
  if (!schedule.hours.has(time.getUTCHours())) return false;
  if (!schedule.months.has(time.getUTCMonth() + 1)) return false;
  const dom = schedule.daysOfMonth.has(time.getUTCDate());
  const dow = schedule.daysOfWeek.has(time.getUTCDay());
  if (schedule.dayOfMonthStar || schedule.dayOfWeekStar) return dom && dow;
  return dom || dow;
}

/** The expressions in `expressions` that Creek cannot run. */
export function unsupportedCrons(expressions: readonly string[]): string[] {
  return expressions.filter((e) => parseCron(e) === null);
}
