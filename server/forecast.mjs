// Exhaustion forecast and burn rate from quota history (mirrors src-tauri/src/forecast.rs).
// Pure functions: `history` is `{ samples: { "<accountId>|<label>": [[ts, remainingPercent], ...] } }`.
// Moved out of server/index.mjs unchanged so the rules can be tested without starting the web server.

export const RECENT_LOOKBACK = 90 * 60;
export const RECENT_MIN_SPAN = 15 * 60;
export const RECENT_MIN_DROP_PCT = 3;
export const AVG_MIN_ELAPSED = 10 * 60;
export const SHORT_AVG_MIN_USED_PCT = 5;
export const LONG_WINDOW_SECS = 2 * 86400;
export const LONG_MIN_ELAPSED = 12 * 3600;
export const LONG_MIN_USED_PCT = 15;

export function windowSecs(label) {
  if (label === "Wk" || label === "週") return 7 * 86400;
  if (label === "Mo") return 30 * 86400;
  if (/^\d+h$/.test(label)) return Number(label.slice(0, -1)) * 3600;
  if (/^\d+d$/.test(label)) return Number(label.slice(0, -1)) * 86400;
  return null;
}

function recentRateWithDrop(series, now, current) {
  if (!Array.isArray(series)) return null;
  const pts = series.filter(([t]) => t >= now - RECENT_LOOKBACK && t < now);
  pts.push([now, current]);
  let i = pts.length - 1;
  while (i > 0 && pts[i - 1][1] >= pts[i][1]) i--;
  const [t0, v0] = pts[i];
  const span = now - t0;
  if (span < RECENT_MIN_SPAN) return null;
  const drop = Math.max(0, v0 - current);
  return { rate: drop / span, drop };
}

function recentRate(series, now, current) {
  const res = recentRateWithDrop(series, now, current);
  return res ? res.rate : null;
}

export function computeForecast(acc, history, now) {
  if (acc.status !== "ok" && acc.status !== "stale") return null;
  if (acc.provider === "antigravity" && acc.status !== "ok") return null;
  let best = null;
  for (const w of acc.primaryWindows ?? []) {
    if (w.label.includes(" ") || w.remainingPercent <= 0) continue;
    const len = windowSecs(w.label);
    if (!len) continue;
    if (w.resetAt != null && w.resetAt <= now) continue;
    const isLong = len >= LONG_WINDOW_SECS;
    const usedPct = Math.max(0, 100 - w.remainingPercent);
    let rate = null;
    if (isLong) {
      // Long windows (weekly/monthly) must NOT extrapolate a 15-90m burst across 7 days.
      if (usedPct >= LONG_MIN_USED_PCT && w.resetAt != null) {
        const elapsed = now - (w.resetAt - len);
        if (elapsed >= LONG_MIN_ELAPSED && elapsed < len) {
          rate = usedPct / elapsed;
        }
      }
    } else {
      const recent = recentRateWithDrop(history.samples[`${acc.id}|${w.label}`], now, w.remainingPercent);
      if (recent) {
        rate = recent.drop >= RECENT_MIN_DROP_PCT ? recent.rate : 0;
      } else if (usedPct >= SHORT_AVG_MIN_USED_PCT && w.resetAt != null) {
        const elapsed = now - (w.resetAt - len);
        if (elapsed >= AVG_MIN_ELAPSED && elapsed < len) {
          rate = usedPct / elapsed;
        }
      }
    }
    if (!rate || rate <= 0) continue;
    const exhaustAt = now + Math.round(w.remainingPercent / rate);
    const beforeReset = w.resetAt != null ? exhaustAt < w.resetAt : exhaustAt - now <= len;
    if (!beforeReset) continue;
    if (!best || exhaustAt < best.exhaustAt) {
      best = {
        label: w.label,
        exhaustAt,
        resetAt: w.resetAt ?? null,
        ratePerHour: Math.round(rate * 3600 * 10) / 10,
      };
    }
  }
  return best;
}

export function computeBurnRate(acc, history, now) {
  if (acc.status !== "ok" && acc.status !== "stale") return null;
  if (acc.provider === "antigravity" && acc.status !== "ok") return null;
  const candidates = (acc.primaryWindows ?? [])
    .filter((w) => !w.label.includes(" "))
    .map((w) => ({ len: windowSecs(w.label), w }))
    .filter((x) => x.len != null)
    .sort((a, b) => a.len - b.len);
  if (!candidates.length) return null;
  const w = candidates[0].w;
  const rate = recentRate(history.samples[`${acc.id}|${w.label}`], now, w.remainingPercent);
  return rate != null ? Math.round(rate * 3600 * 10) / 10 : null;
}
