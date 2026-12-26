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
  parsedHours: ParsedOpenHours | null;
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
    return {
      available: false,
      reason: 'Restaurant is currently marked closed (is_open=false).',
      currentIstTime: ist.formattedTime,
      parsedHours: openHours ? parseOpenHours(openHours) : null,
    };
  }

  if (!openHours) {
    return {
      available: false,
      reason: 'Restaurant opening hours are unavailable.',
      currentIstTime: ist.formattedTime,
      parsedHours: null,
    };
  }

  const parsed = parseOpenHours(openHours);
  if (!parsed) {
    return {
      available: false,
      reason: `Restaurant opening hours "${openHours}" are invalid.`,
      currentIstTime: ist.formattedTime,
      parsedHours: null,
    };
  }

  const current = ist.minutesSinceMidnight;
  const withinHours = parsed.crossesMidnight
    ? current >= parsed.openMinutes || current < parsed.closeMinutes
    : current >= parsed.openMinutes && current < parsed.closeMinutes;

  if (!withinHours) {
    return {
      available: false,
      reason: `Restaurant is outside operating hours (${openHours} IST; current time ${ist.formattedTime} IST).`,
      currentIstTime: ist.formattedTime,
      parsedHours: parsed,
    };
  }

  return {
    available: true,
    reason: 'Open and accepting orders.',
    currentIstTime: ist.formattedTime,
    parsedHours: parsed,
  };
}
