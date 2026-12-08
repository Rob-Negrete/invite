const TITLE = 'Los quince de Lorelai';
const TIME_ZONE = 'America/Mexico_City';

function escapeCalendarText(value) {
  return value.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[,;]/g, '\\$&');
}

function calendarDate(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function foldCalendarLine(line) {
  // iCalendar limits physical lines to 75 UTF-8 bytes, including continuation spaces.
  let folded = '';
  let bytes = 0;
  for (const character of line) {
    const width = Buffer.byteLength(character);
    if (bytes + width > 75) {
      folded += '\r\n ';
      bytes = 1;
    }
    folded += character;
    bytes += width;
  }
  return folded;
}

function readCeremony(env, prefix, label, id, fallbackPrefix = prefix) {
  const startValue = env[`${prefix}_START`] ?? env[`${fallbackPrefix}_START`];
  const start = startValue ? new Date(startValue) : null;
  if (start && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(startValue) ||
      Number.isNaN(start.getTime()))) {
    throw new Error(`${prefix}_START must be an ISO date and time with a UTC offset.`);
  }
  const mapsValue = env[`${prefix}_MAPS_URL`] ?? env[`${fallbackPrefix}_MAPS_URL`];
  const mapsUrl = mapsValue ? new URL(mapsValue) : null;
  if (mapsUrl && mapsUrl.protocol !== 'https:') {
    throw new Error(`${prefix}_MAPS_URL must use HTTPS.`);
  }
  const mapImage = env[`${prefix}_MAP_IMAGE`] ?? '';
  if (mapImage && !/^\/assets\/images\/[a-z0-9_-]+\.(?:png|jpe?g|webp)$/i.test(mapImage)) {
    throw new Error(`${prefix}_MAP_IMAGE must reference an image under /assets/images/.`);
  }
  return {
    start,
    details: {
      id,
      label,
      date: start ? new Intl.DateTimeFormat('es-MX', {
        dateStyle: 'long', timeZone: TIME_ZONE
      }).format(start) : '',
      time: start ? new Intl.DateTimeFormat('es-MX', {
        timeStyle: 'short', timeZone: TIME_ZONE
      }).format(start) : '',
      location: (env[`${prefix}_LOCATION`] ?? env[`${fallbackPrefix}_LOCATION`] ?? '').trim(),
      maps_url: mapsUrl?.href ?? '',
      map_image: mapImage
    }
  };
}

function createEventDetails(env = process.env) {
  const ceremonies = [
    readCeremony(env, 'MASS', 'Misa', 'mass'),
    readCeremony(env, 'RECEPTION', 'Recepción', 'reception', 'EVENT')
  ];
  const scheduled = ceremonies.filter(({start}) => start);
  const event = {
    title: TITLE,
    ceremonies: ceremonies.map(({details}) => details),
    calendar_available: scheduled.length > 0
  };

  function calendar() {
    const stamp = calendarDate(new Date());
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//XV Invite//Event Calendar//ES',
      ...scheduled.flatMap(({start, details}) => [
        'BEGIN:VEVENT',
        `UID:lorelai-xv${details.id === 'mass' ? '-mass' : ''}@xv-invite`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${calendarDate(start)}`,
        `SUMMARY:${escapeCalendarText(`${TITLE} · ${details.label}`)}`,
        ...(details.location ? [`LOCATION:${escapeCalendarText(details.location)}`] : []),
        ...(details.maps_url ? [`URL:${details.maps_url}`] : []),
        'END:VEVENT'
      ]),
      'END:VCALENDAR',
      ''
    ].map(foldCalendarLine).join('\r\n');
  }

  return {event, calendar};
}

module.exports = {createEventDetails};
