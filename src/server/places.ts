import type { Queryable } from "./db.js";

/**
 * Where a purchase happened, in words: "Broadway, NYC" for a transaction's latitude and
 * longitude. Looked up with a Nominatim server (OpenStreetMap's own by default), once per spot
 * (the coordinates rounded to four decimals, about 11 m), and kept in `place`.
 *
 * Nominatim's usage policy (https://operations.osmfoundation.org/policies/nominatim/): at most
 * one request a second, an identifying User-Agent, results cached. Requests here go one at a
 * time, `minIntervalMs` apart, and send only the coordinates.
 */

/** The parts of a Nominatim address this uses. */
export interface NominatimAddress {
  road?: string;
  pedestrian?: string;
  footway?: string;
  neighbourhood?: string;
  suburb?: string;
  quarter?: string;
  city?: string;
  town?: string;
  village?: string;
  hamlet?: string;
  municipality?: string;
  county?: string;
}

/** A street's kind, shortened when it ends the name ("Court Street" → "Court St"). */
const STREET_TYPES: Record<string, string> = {
  Avenue: "Ave",
  Street: "St",
  Boulevard: "Blvd",
  Road: "Rd",
  Place: "Pl",
  Drive: "Dr",
  Lane: "Ln",
  Parkway: "Pkwy",
  Square: "Sq",
  Court: "Ct",
  Terrace: "Ter",
  Highway: "Hwy",
  Expressway: "Expy",
};
/** A direction, shortened when it starts the name ("West 4th Street" → "W 4th St"). */
const DIRECTIONS: Record<string, string> = {
  North: "N",
  South: "S",
  East: "E",
  West: "W",
};

/** Cities better known by their initials. */
const CITY_SHORT: Record<string, string> = {
  "City of New York": "NYC",
  "New York": "NYC",
  "Los Angeles": "LA",
  "San Francisco": "SF",
  "Washington, D.C.": "DC",
  Washington: "DC",
};

/** "West 4th Street" → "W 4th St"; "Avenue of the Americas" and "Broadway" stay. */
export function shortStreet(street: string): string {
  const words = street.split(" ");
  if (words.length < 2) return street;
  const last = words.length - 1;
  return words.map((w, i) => (i === 0 && last > 1 ? (DIRECTIONS[w] ?? w) : i === last ? (STREET_TYPES[w] ?? w) : w)).join(" ");
}

/** "Broadway, NYC": the street and the city, short; null when neither is known. */
export function shortPlace(a: NominatimAddress): string | null {
  const street = a.road ?? a.pedestrian ?? a.footway;
  const city = a.city ?? a.town ?? a.village ?? a.hamlet ?? a.municipality;
  const area = a.neighbourhood ?? a.suburb ?? a.quarter;
  const parts = [street ? shortStreet(street) : area, city ? (CITY_SHORT[city] ?? city) : a.county].filter((p): p is string => !!p);
  return parts.length ? [...new Set(parts)].join(", ") : null;
}

export interface PlaceLookupOptions {
  /** The Nominatim server, e.g. https://nominatim.openstreetmap.org. */
  url: string;
  userAgent: string;
  /** Least time between two requests to the server. */
  minIntervalMs?: number;
  /** Gives up on a request after this long. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const key = (lat: number, lon: number) => [Math.round(lat * 1e4), Math.round(lon * 1e4)] as const;

export class PlaceLookup {
  private readonly fetch: typeof fetch;
  /** The last request's turn: the next waits for it, then for the interval. */
  private queue: Promise<unknown> = Promise.resolve();
  private last = 0;
  /** Lookups under way, by spot: a second ask for one waits on the first. */
  private readonly pending = new Map<string, Promise<string | null>>();

  constructor(
    private readonly db: Queryable,
    private readonly options: PlaceLookupOptions,
  ) {
    this.fetch = options.fetch ?? fetch;
  }

  /** The spot's label: kept, or looked up now. Null if it has no address, or the lookup failed. */
  async label(lat: number, lon: number): Promise<string | null> {
    const [latE4, lonE4] = key(lat, lon);
    const kept = await this.db.query<{ label: string | null }>("SELECT label FROM place WHERE lat_e4 = $1 AND lon_e4 = $2", [latE4, lonE4]);
    if (kept.rows[0]) return kept.rows[0].label;
    const id = `${latE4},${lonE4}`;
    let lookup = this.pending.get(id);
    if (!lookup) {
      lookup = this.lookUp(latE4, lonE4).finally(() => this.pending.delete(id));
      this.pending.set(id, lookup);
    }
    return lookup;
  }

  private async lookUp(latE4: number, lonE4: number): Promise<string | null> {
    const turn = this.queue.then(async () => {
      const wait = this.last + (this.options.minIntervalMs ?? 1100) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.last = Date.now();
      const url = new URL("/reverse", this.options.url);
      url.search = new URLSearchParams({
        format: "jsonv2",
        lat: (latE4 / 1e4).toFixed(4),
        lon: (lonE4 / 1e4).toFixed(4),
        zoom: "17",
        addressdetails: "1",
      }).toString();
      const res = await this.fetch(url, {
        headers: { "User-Agent": this.options.userAgent, Accept: "application/json", "Accept-Language": "en" },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
      if (!res.ok) throw new Error(`geocoder answered ${res.status}`);
      return (await res.json()) as { address?: NominatimAddress; error?: string };
    });
    this.queue = turn.catch(() => undefined);
    // A failure (no network, a refusal) is not kept: the next ask tries again.
    const body = await turn;
    const label = body.address ? shortPlace(body.address) : null;
    await this.db.query(
      "INSERT INTO place (lat_e4, lon_e4, label) VALUES ($1, $2, $3) ON CONFLICT (lat_e4, lon_e4) DO UPDATE SET label = EXCLUDED.label, looked_up_at = now()",
      [latE4, lonE4, label],
    );
    return label;
  }
}
