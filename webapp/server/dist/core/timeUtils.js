export function parseTimeToMinutes(time24) {
    if (!time24)
        return null;
    const match = /^(\d{1,2}):(\d{2})$/.exec(time24.trim());
    if (!match)
        return null;
    const h = Number.parseInt(match[1], 10);
    const m = Number.parseInt(match[2], 10);
    if (h < 0 || h > 23 || m < 0 || m > 59)
        return null;
    return h * 60 + m;
}
export function matchesTimeWindow(time24, window, customStart, customEnd) {
    if (window === 'any')
        return true;
    if (window === 'custom') {
        const showMins = parseTimeToMinutes(time24);
        if (showMins === null)
            return true;
        const startMins = parseTimeToMinutes(customStart);
        const endMins = parseTimeToMinutes(customEnd);
        if (startMins === null && endMins === null)
            return true;
        if (startMins !== null && endMins === null)
            return showMins >= startMins;
        if (startMins === null && endMins !== null)
            return showMins <= endMins;
        if (startMins <= endMins) {
            return showMins >= startMins && showMins <= endMins;
        }
        return showMins >= startMins || showMins <= endMins;
    }
    const hour = Number.parseInt(time24.split(':')[0] ?? '0', 10);
    if (Number.isNaN(hour))
        return true;
    if (window === 'morning')
        return hour < 12;
    if (window === 'afternoon')
        return hour >= 12 && hour < 17;
    return hour >= 17;
}
export function isShowBookable(show, now = new Date()) {
    if (show.status !== 'Selling' || show.availableSeats <= 0) {
        return false;
    }
    const cutoffMin = show.effectiveOnlineSalesCutoffMinutes ?? 60;
    const startIso = `${show.date}T${show.time}:00+06:00`;
    const startMs = Date.parse(startIso);
    if (Number.isNaN(startMs))
        return true;
    return now.getTime() < startMs - cutoffMin * 60_000;
}
export function formatShowTime12h(time24) {
    const [hStr, mStr] = time24.split(':');
    const h = Number.parseInt(hStr ?? '0', 10);
    const m = mStr ?? '00';
    if (Number.isNaN(h))
        return time24;
    const suffix = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    return `${hour12}:${m} ${suffix}`;
}
