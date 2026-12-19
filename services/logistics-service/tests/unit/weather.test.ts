import { describe, expect, it, vi } from 'vitest';

import { WeatherClient, toWeather } from '../../src/adapters/weather-client.js';

describe('toWeather (home card)', () => {
  it('maps Open-Meteo and warns when rain is likely in the next 6 h', () => {
    const w = toWeather({
      current: {
        time: '2026-12-03T14:00',
        temperature_2m: 29.6,
        relative_humidity_2m: 71.2,
        precipitation: 0,
        wind_speed_10m: 12.4,
        weather_code: 2,
      },
      hourly: {
        time: ['2026-12-03T14:00', '2026-12-03T15:00', '2026-12-03T16:00'],
        precipitation_probability: [10, null, 75],
      },
    });
    expect(w).toMatchObject({ tempC: 30, summary: 'Partly cloudy', humidityPct: 71, windKmh: 12 });
    expect(w?.warning?.from).toBe('2026-12-03T16:00');
    expect(w?.warning?.text).toContain('16:00');
  });

  it('no current block → null; no rain → no warning', () => {
    expect(toWeather({})).toBeNull();
    expect(
      toWeather({
        current: {
          time: 't',
          temperature_2m: 20,
          relative_humidity_2m: 50,
          precipitation: 0,
          wind_speed_10m: 3,
          weather_code: 63,
        },
      })?.warning,
    ).toBeNull();
  });
});

describe('WeatherClient.at', () => {
  it('builds a valid redis key for a cell and returns the cached card', async () => {
    const weather = { tempC: 24 };
    const get = vi.fn((_key: string) =>
      Promise.resolve(JSON.stringify({ at: Date.now(), weather })),
    );
    const client = new WeatherClient({
      config: { WEATHER_ENABLED: true } as never,
      logger: { warn: vi.fn() } as never,
      redis: () => ({ get }) as never,
    });
    await expect(client.at({ lat: 23.2599, lng: 77.4126 })).resolves.toEqual(weather);
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/:weather:23\.3_77\.4$/));
  });
});
