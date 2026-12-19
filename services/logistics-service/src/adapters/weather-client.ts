import type { Logger } from '@farmx/common/logger';
import { type Redis, logisticsKeys } from '@farmx/infra/redis';

import type { LogisticsConfig } from '../config/index.js';

export interface Weather {
  tempC: number;
  summary: string;
  humidityPct: number;
  precipMm: number;
  windKmh: number;
  /** Rain likely in the next 6 h (probability ≥ 60 %). */
  warning: { from: string; text: string } | null;
  asOf: string;
}

interface OpenMeteo {
  current?: {
    time: string;
    temperature_2m: number;
    relative_humidity_2m: number;
    precipitation: number;
    wind_speed_10m: number;
    weather_code: number;
  };
  hourly?: { time: string[]; precipitation_probability: (number | null)[] };
}

const FRESH_S = 30 * 60;
const KEEP_S = 60 * 60;

const summaryOf = (code: number): string =>
  code === 0
    ? 'Clear'
    : code <= 3
      ? 'Partly cloudy'
      : code <= 48
        ? 'Fog'
        : code <= 57
          ? 'Drizzle'
          : code <= 67
            ? 'Rain'
            : code <= 77
              ? 'Snow'
              : code <= 82
                ? 'Rain showers'
                : 'Thunderstorm';

/** Open-Meteo answer → the home card (pure; unit-tested). */
export const toWeather = (r: OpenMeteo): Weather | null => {
  const c = r.current;
  if (c === undefined) return null;
  const times = r.hourly?.time ?? [];
  const probs = r.hourly?.precipitation_probability ?? [];
  const i = probs.findIndex((p) => p !== null && p >= 60);
  const from = i < 0 ? undefined : times[i];
  return {
    tempC: Math.round(c.temperature_2m),
    summary: summaryOf(c.weather_code),
    humidityPct: Math.round(c.relative_humidity_2m),
    precipMm: c.precipitation,
    windKmh: Math.round(c.wind_speed_10m),
    warning:
      from === undefined
        ? null
        : {
            from,
            text: `Rain likely from ${from.slice(11, 16)}: keep boxes covered and drive slow`,
          },
    asOf: c.time,
  };
};

/**
 * Home weather card (D-67 §3.1): Open-Meteo (no API key) for a ~11 km grid cell around the driver /
 * node, cached in Redis. A read never waits for the network: a stale or missing cell is refreshed
 * in the background (one refresher per cell) and the card shows the cached value or null.
 */
export class WeatherClient {
  constructor(
    private readonly deps: { config: LogisticsConfig; logger: Logger; redis: () => Redis },
  ) {}

  async at(p: { lat: number; lng: number }): Promise<Weather | null> {
    if (!this.deps.config.WEATHER_ENABLED) return null;
    // "_" and not ",": redis key parts refuse commas (the throw turned the whole Home screen into a 500).
    const cell = `${p.lat.toFixed(1)}_${p.lng.toFixed(1)}`;
    const key = logisticsKeys.weather(cell);
    let cached: { at: number; weather: Weather | null } | null;
    try {
      const raw = await this.deps.redis().get(key);
      cached = raw === null ? null : (JSON.parse(raw) as { at: number; weather: Weather | null });
    } catch (err) {
      this.deps.logger.warn({ err }, 'weather cache unavailable');
      return null;
    }
    if (cached === null || Date.now() - cached.at > FRESH_S * 1000) void this.refresh(cell, key);
    return cached?.weather ?? null;
  }

  private async refresh(cell: string, key: string): Promise<void> {
    const redis = this.deps.redis();
    try {
      if ((await redis.set(`${key}:lock`, '1', 'EX', 60, 'NX')) === null) return;
      const [lat, lng] = cell.split('_');
      const url = `${this.deps.config.WEATHER_API_URL}?latitude=${lat ?? ''}&longitude=${lng ?? ''}&current=temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,weather_code&hourly=precipitation_probability&forecast_hours=6&timezone=Asia%2FKolkata`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`weather ${String(res.status)}`);
      const weather = toWeather((await res.json()) as OpenMeteo);
      await redis.set(key, JSON.stringify({ at: Date.now(), weather }), 'EX', KEEP_S);
    } catch (err) {
      this.deps.logger.warn({ err, cell }, 'weather refresh failed');
    }
  }
}
