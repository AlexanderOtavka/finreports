import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/server/config.js";
import { PlaceLookup, shortPlace, shortStreet } from "../src/server/places.js";
import { freshDb } from "./helpers.js";

describe("shortPlace", () => {
  it("names the street and the city, short", () => {
    expect(shortPlace({ road: "Broadway", neighbourhood: "Flatiron District", suburb: "Manhattan", city: "New York" })).toBe("Broadway, NYC");
    expect(shortPlace({ road: "Wythe Avenue", suburb: "Brooklyn", city: "City of New York" })).toBe("Wythe Ave, NYC");
    expect(shortPlace({ road: "North 6th Street", city: "Portland" })).toBe("N 6th St, Portland");
    expect(shortPlace({ pedestrian: "Pike Place", town: "Seattle" })).toBe("Pike Pl, Seattle");
  });

  it("falls back to the neighborhood, then the county, and to nothing", () => {
    expect(shortPlace({ neighbourhood: "Park Slope", city: "New York" })).toBe("Park Slope, NYC");
    expect(shortPlace({ road: "Route 9", county: "Dutchess County" })).toBe("Route 9, Dutchess County");
    expect(shortPlace({})).toBeNull();
  });

  it("shortens only whole words", () => {
    expect(shortStreet("Westminster Street")).toBe("Westminster St");
    expect(shortStreet("Avenue of the Americas")).toBe("Avenue of the Americas");
    expect(shortStreet("Court Street")).toBe("Court St");
    expect(shortStreet("West Street")).toBe("West St");
  });
});

describe("PlaceLookup", async () => {
  const db = await freshDb({ seed: false });

  const nominatim = (answers: Array<object | Error>) => {
    const calls: URL[] = [];
    const fake = (async (url: URL | string) => {
      calls.push(new URL(url));
      const next = answers.shift();
      if (!next) throw new Error("no more answers");
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next), { status: 200 });
    }) as typeof fetch;
    return { calls, fake };
  };

  it("looks a spot up once, then keeps it", async () => {
    const { calls, fake } = nominatim([{ address: { road: "Broadway", city: "New York" } }]);
    const places = new PlaceLookup(db, { url: "https://geo.example", userAgent: "test", minIntervalMs: 0, fetch: fake });
    expect(await places.label(40.73921, -73.98968)).toBe("Broadway, NYC");
    // A few meters off: the same spot, from the table.
    expect(await places.label(40.73919, -73.98972)).toBe("Broadway, NYC");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.pathname).toBe("/reverse");
    expect(calls[0]!.searchParams.get("lat")).toBe("40.7392");
    expect(calls[0]!.searchParams.get("lon")).toBe("-73.9897");
  });

  it("asks once for a spot asked for twice at the same time", async () => {
    const { calls, fake } = nominatim([{ address: { road: "Court Street", city: "New York" } }]);
    const places = new PlaceLookup(db, { url: "https://geo.example", userAgent: "test", minIntervalMs: 0, fetch: fake });
    expect(await Promise.all([places.label(40.69, -73.99), places.label(40.69, -73.99)])).toEqual(["Court St, NYC", "Court St, NYC"]);
    expect(calls).toHaveLength(1);
  });

  it("keeps a spot with no address, but not a failed lookup", async () => {
    const { calls, fake } = nominatim([{ error: "Unable to geocode" }, new Error("offline"), { address: { road: "Main Street", town: "Beacon" } }]);
    const places = new PlaceLookup(db, { url: "https://geo.example", userAgent: "test", minIntervalMs: 0, fetch: fake });
    expect(await places.label(10, 10)).toBeNull();
    expect(await places.label(10, 10)).toBeNull();
    await expect(places.label(41.5, -73.97)).rejects.toThrow("offline");
    expect(await places.label(41.5, -73.97)).toBe("Main St, Beacon");
    expect(calls).toHaveLength(3);
  });

  it("waits between requests", async () => {
    const { calls, fake } = nominatim([{ address: { road: "A" } }, { address: { road: "B" } }]);
    const places = new PlaceLookup(db, { url: "https://geo.example", userAgent: "test", minIntervalMs: 150, fetch: fake });
    const start = Date.now();
    await Promise.all([places.label(1, 1), places.label(2, 2)]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(140);
    expect(calls).toHaveLength(2);
  });
});

describe("geocoder config", () => {
  it("is on with the real ledger, off with the sample one, and can be turned off", () => {
    const login = { OAUTH_CLIENT_ID: "x", OAUTH_CLIENT_SECRET: "y", ALLOWED_EMAILS: "a@b.c", PUBLIC_ORIGIN: "https://f.example", FIREFLY_TOKEN: "t" };
    expect(loadConfig(login).geocoder.url).toBe("https://nominatim.openstreetmap.org");
    expect(loadConfig({ ...login, GEOCODER_URL: "off" }).geocoder.url).toBeNull();
    expect(loadConfig({ ...login, BACKEND: "sample" }).geocoder.url).toBeNull();
    expect(loadConfig({ ...login, BACKEND: "sample", GEOCODER_URL: "http://nominatim.local:8080" }).geocoder.url).toBe("http://nominatim.local:8080");
    expect(() => loadConfig({ ...login, GEOCODER_URL: "nominatim" })).toThrow("GEOCODER_URL");
  });
});
