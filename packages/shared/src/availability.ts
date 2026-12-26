const OPEN_HOURS_REGEX = /^([01]\d|2[0-3]):([0-5]\d)-(([01]\d|2[0-3]):([0-5]\d)|24:00)$/;

export interface ParsedOpenHours {
  openMinutes: number;
  closeMinutes: number;
  crossesMidnight: boolean;
}

export interface AvailabilityResult {
  available: boolean;
  reason: string;
  currentIstTime: string;
  nextOpenTimeIst: string | null;
  parsedHours: ParsedOpenHours | null;
}

function formatMinutesAsHhMm(totalMinutes: number): string {
  const norm = ((totalMinutes % 1440) + 1440) % 1440;
  const hh = String(Math.floor(norm / 60)).padStart(2, '0');
  const mm = String(norm % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Computes the next opening time in Asia/Kolkata (IST) when a restaurant is
 * currently outside its scheduled opening hours.
 */
export function getNextOpeningInfo(
  openHours: string | null | undefined,
  now: Date = new Date(),
): { nextOpenTimeIst: string | null; opensInMinutes: number | null } {
  if (!openHours) return { nextOpenTimeIst: null, opensInMinutes: null };
  const parsed = parseOpenHours(openHours);
  if (!parsed) return { nextOpenTimeIst: null, opensInMinutes: null };

  const ist = getIstTimeInfo(now);
  const current = ist.minutesSinceMidnight;
  const openTimeStr = formatMinutesAsHhMm(parsed.openMinutes);

  if (current < parsed.openMinutes) {
    return {
      nextOpenTimeIst: `${openTimeStr} IST today`,
      opensInMinutes: parsed.openMinutes - current,
    };
  }
  return {
    nextOpenTimeIst: `${openTimeStr} IST tomorrow`,
    opensInMinutes: 1440 - current + parsed.openMinutes,
  };
}

export function parseOpenHours(openHours: string): ParsedOpenHours | null {
  const trimmed = openHours.trim();
  const match = OPEN_HOURS_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }

  const openHour = Number(match[1]);
  const openMinute = Number(match[2]);
  const closeStr = match[3] ?? '';

  let closeHour: number;
  let closeMinute: number;
  if (closeStr === '24:00') {
    closeHour = 24;
    closeMinute = 0;
  } else {
    closeHour = Number(match[4]);
    closeMinute = Number(match[5]);
  }

  const openMinutes = openHour * 60 + openMinute;
  const closeMinutes = closeHour * 60 + closeMinute;

  if (openMinutes === closeMinutes) {
    return null;
  }

  return {
    openMinutes,
    closeMinutes,
    crossesMidnight: closeMinutes < openMinutes,
  };
}

export function getIstTimeInfo(now: Date = new Date()): {
  minutesSinceMidnight: number;
  formattedTime: string;
} {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(now);
  const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minutePart = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const hour = Number(hourPart);
  const minute = Number(minutePart);

  return {
    minutesSinceMidnight: hour * 60 + minute,
    formattedTime: `${hourPart}:${minutePart}`,
  };
}

export function checkRestaurantAvailability(
  isOpen: boolean,
  openHours: string | null | undefined,
  now: Date = new Date(),
): AvailabilityResult {
  const ist = getIstTimeInfo(now);

  if (!isOpen) {
    const parsed = openHours ? parseOpenHours(openHours) : null;
    return {
      available: false,
      reason: parsed
        ? `Restaurant is currently marked closed (is_open=false; scheduled hours ${openHours} IST, no confirmed reopening time).`
        : 'Restaurant is currently marked closed (is_open=false).',
      currentIstTime: ist.formattedTime,
      nextOpenTimeIst: null,
      parsedHours: parsed,
    };
  }

  if (!openHours) {
    return {
      available: false,
      reason: 'Restaurant opening hours are unavailable.',
      currentIstTime: ist.formattedTime,
      nextOpenTimeIst: null,
      parsedHours: null,
    };
  }

  const parsed = parseOpenHours(openHours);
  if (!parsed) {
    return {
      available: false,
      reason: `Restaurant opening hours "${openHours}" are invalid.`,
      currentIstTime: ist.formattedTime,
      nextOpenTimeIst: null,
      parsedHours: null,
    };
  }

  const current = ist.minutesSinceMidnight;
  const withinHours = parsed.crossesMidnight
    ? current >= parsed.openMinutes || current < parsed.closeMinutes
    : current >= parsed.openMinutes && current < parsed.closeMinutes;

  if (!withinHours) {
    const nextOpen = getNextOpeningInfo(openHours, now);
    return {
      available: false,
      reason: `Restaurant is outside operating hours (${openHours} IST; current time ${ist.formattedTime} IST)${nextOpen.nextOpenTimeIst ? `. Next opens at ${nextOpen.nextOpenTimeIst}.` : '.'}`,
      currentIstTime: ist.formattedTime,
      nextOpenTimeIst: nextOpen.nextOpenTimeIst,
      parsedHours: parsed,
    };
  }

  return {
    available: true,
    reason: 'Open and accepting orders.',
    currentIstTime: ist.formattedTime,
    nextOpenTimeIst: null,
    parsedHours: parsed,
  };
}
