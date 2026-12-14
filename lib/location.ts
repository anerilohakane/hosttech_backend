export interface NormalizedLocation {
  latitude?: number;
  longitude?: number;
  mapUrl?: string;
}

export interface LocationSuggestion {
  id: string;
  title: string;
  subtitle: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  latitude: number;
  longitude: number;
  mapUrl: string;
}

const ABBREVIATION_MAP: Array<[RegExp, string]> = [
  [/\bhoste\b/gi, 'hostel'],
  [/\bhstl\b/gi, 'hostel'],
  [/\bcoll\b/gi, 'college'],
  [/\bclg\b/gi, 'college'],
  [/\bnr\b/gi, 'near'],
  [/\bopp\.?\b/gi, 'opposite'],
  [/\brd\.?\b/gi, 'road'],
  [/\bsoc\.?\b/gi, 'society'],
  [/\bstn\.?\b/gi, 'station'],
  [/\bapt\.?s?\b/gi, 'apartment'],
  [/\bbldg\.?\b/gi, 'building'],
  [/\bngr\.?\b/gi, 'nagar'],
  [/\bmkt\.?\b/gi, 'market'],
];

const LANDMARK_SPLIT_RE =
  /\b(?:near|opposite|opp|behind|beside|next\s+to|in\s+front\s+of|front\s+of|close\s+to|above|below)\b/i;

export function expandAddressAbbreviations(input: string): string {
  let out = String(input || '').trim();
  for (const [pattern, replacement] of ABBREVIATION_MAP) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function buildSearchQueryCandidates(rawQuery: string, cityHint?: string): string[] {
  const raw = String(rawQuery || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];

  const expanded = expandAddressAbbreviations(raw);
  const city = String(cityHint || '').trim();
  const candidates: string[] = [];

  const add = (val: string) => {
    const clean = val.replace(/^[,.\s-]+|[,.\s-]+$/g, '').replace(/\s+/g, ' ').trim();
    if (clean.length >= 3 && !candidates.some((c) => c.toLowerCase() === clean.toLowerCase())) {
      candidates.push(clean);
    }
  };

  add(expanded);
  if (city && !expanded.toLowerCase().includes(city.toLowerCase())) {
    add(`${expanded}, ${city}`);
  }

  // Extract landmark clause after "near", "opposite", "behind", etc.
  const match = LANDMARK_SPLIT_RE.exec(expanded);
  if (match && typeof match.index === 'number') {
    const before = expanded.slice(0, match.index).trim();
    const after = expanded.slice(match.index + match[0].length).trim();
    if (after) {
      add(city && !after.toLowerCase().includes(city.toLowerCase()) ? `${after}, ${city}` : after);
      add(after);
    }
    if (before) {
      add(city && !before.toLowerCase().includes(city.toLowerCase()) ? `${before}, ${city}` : before);
      add(before);
    }
  }

  // Tail tokens fallback (last 3 and 2 words)
  const words = expanded.split(/[\s,]+/).filter((w) => w.length >= 2);
  if (words.length >= 3) {
    add(words.slice(-3).join(' '));
  }
  if (words.length >= 2) {
    add(words.slice(-2).join(' '));
  }

  return candidates.slice(0, 6);
}

export function normalizeIndianState(stateRaw?: string): string {
  const s = String(stateRaw || '').trim();
  if (!s) return '';
  if (/delhi/i.test(s)) return 'Delhi';
  return s;
}

export function normalizeIndianCity(rawCity?: string): string {
  return String(rawCity || '')
    .replace(/\s+(District|Subdistrict|Taluka|Tehsil)$/i, '')
    .trim();
}

export function parseNominatimRecord(rec: any): LocationSuggestion | null {
  const lat = Number(rec?.lat);
  const lng = Number(rec?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const addr = rec?.address || {};
  const city =
    normalizeIndianCity(addr.city) ||
    normalizeIndianCity(addr.state_district) ||
    normalizeIndianCity(addr.town) ||
    normalizeIndianCity(addr.village) ||
    normalizeIndianCity(addr.city_district) ||
    normalizeIndianCity(addr.county);

  const state = normalizeIndianState(addr.state);
  const rawPin = typeof addr.postcode === 'string' ? addr.postcode.replace(/\D/g, '').slice(0, 6) : '';
  const pincode = /^[1-9][0-9]{5}$/.test(rawPin) ? rawPin : '';

  const streetParts = [
    addr.house_number,
    addr.road,
    addr.neighbourhood,
    addr.suburb,
    addr.town && addr.town !== city ? addr.town : '',
  ]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean);

  const uniqueStreetParts = streetParts.filter(
    (part, idx) => streetParts.findIndex((x) => x.toLowerCase() === part.toLowerCase()) === idx
  );

  const displayParts = typeof rec?.display_name === 'string'
    ? rec.display_name.split(',').map((s: string) => s.trim()).filter(Boolean)
    : [];

  const title = rec?.name?.trim() || displayParts[0] || uniqueStreetParts[0] || city || 'Selected Location';
  const streetAddress =
    uniqueStreetParts.join(', ') || displayParts.slice(0, 3).join(', ') || title;
  const subtitle = [city, state, pincode].filter(Boolean).join(', ') || rec?.display_name || '';

  return {
    id: `nom_${rec?.osm_type || 'x'}_${rec?.osm_id || `${lat}_${lng}`}`,
    title,
    subtitle,
    address: streetAddress,
    city,
    state,
    pincode,
    latitude: Number(lat.toFixed(7)),
    longitude: Number(lng.toFixed(7)),
    mapUrl: `https://www.google.com/maps/search/?api=1&query=${Number(lat.toFixed(7))},${Number(lng.toFixed(7))}`,
  };
}

export function parsePhotonFeature(feat: any): LocationSuggestion | null {
  const coords = feat?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const p = feat?.properties || {};
  const city =
    normalizeIndianCity(p.city) ||
    normalizeIndianCity(p.county) ||
    normalizeIndianCity(p.district) ||
    normalizeIndianCity(p.locality);
  const state = normalizeIndianState(p.state);
  const rawPin = typeof p.postcode === 'string' ? p.postcode.replace(/\D/g, '').slice(0, 6) : '';
  const pincode = /^[1-9][0-9]{5}$/.test(rawPin) ? rawPin : '';

  const streetParts = [p.housenumber, p.street, p.locality, p.district]
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter((x) => Boolean(x) && x.toLowerCase() !== city.toLowerCase());

  const title = p.name || streetParts[0] || city || 'Selected Location';
  const streetAddress = [...new Set([p.name, ...streetParts].filter(Boolean))].join(', ') || title;
  const subtitle = [streetParts.join(', '), city, state, pincode].filter(Boolean).join(', ');

  return {
    id: `pho_${p.osm_id || `${lat}_${lng}`}`,
    title,
    subtitle,
    address: streetAddress,
    city,
    state,
    pincode,
    latitude: Number(lat.toFixed(7)),
    longitude: Number(lng.toFixed(7)),
    mapUrl: `https://www.google.com/maps/search/?api=1&query=${Number(lat.toFixed(7))},${Number(lng.toFixed(7))}`,
  };
}

async function queryGoogleGeocodingServer(query: string): Promise<LocationSuggestion[]> {
  const apiKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  if (!apiKey) return [];
  try {
    const resp = await fetch(
      `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(query)}&region=in&key=${encodeURIComponent(apiKey)}`
    );
    if (!resp.ok) return [];
    const data = await resp.json();
    if (!Array.isArray(data?.results)) return [];

    return data.results.slice(0, 5).map((r: any, idx: number): LocationSuggestion => {
      const loc = r.geometry?.location || {};
      const lat = Number(Number(loc.lat).toFixed(7));
      const lng = Number(Number(loc.lng).toFixed(7));
      const comps: any[] = Array.isArray(r.address_components) ? r.address_components : [];
      const findComp = (types: string[]) =>
        comps.find((c) => types.some((t) => Array.isArray(c.types) && c.types.includes(t)))?.long_name || '';

      const city = normalizeIndianCity(findComp(['locality', 'administrative_area_level_2']));
      const state = normalizeIndianState(findComp(['administrative_area_level_1']));
      const rawPin = findComp(['postal_code']).replace(/\D/g, '').slice(0, 6);
      const pincode = /^[1-9][0-9]{5}$/.test(rawPin) ? rawPin : '';
      const route = findComp(['route']);
      const subloc = findComp(['sublocality_level_2', 'sublocality_level_1', 'sublocality', 'neighborhood']);
      const streetAddress = [findComp(['premise', 'point_of_interest']), route, subloc].filter(Boolean).join(', ') || r.formatted_address;

      return {
        id: `gm_${r.place_id || idx}`,
        title: findComp(['point_of_interest', 'premise']) || r.formatted_address?.split(',')[0] || streetAddress,
        subtitle: r.formatted_address || [city, state, pincode].filter(Boolean).join(', '),
        address: streetAddress,
        city,
        state,
        pincode,
        latitude: lat,
        longitude: lng,
        mapUrl: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
      };
    });
  } catch {
    return [];
  }
}

export async function searchLocationSuggestions(
  rawQuery: string,
  cityHint?: string
): Promise<LocationSuggestion[]> {
  const candidates = buildSearchQueryCandidates(rawQuery, cityHint);
  if (candidates.length === 0) return [];

  // 1. Optional Google Geocoding API when GOOGLE_MAPS_API_KEY is configured
  const googleHits = await queryGoogleGeocodingServer(candidates[0]);
  if (googleHits.length > 0) return googleHits;

  const collected: LocationSuggestion[] = [];
  const seenKeys = new Set<string>();
  const addResult = (item: LocationSuggestion | null) => {
    if (!item) return;
    const key = `${item.latitude.toFixed(4)}_${item.longitude.toFixed(4)}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      collected.push(item);
    }
  };

  // 2. Query Nominatim + Photon sequentially across progressive candidates (full -> landmark -> tail)
  for (const candidate of candidates) {
    try {
      const [nomResp, phoResp] = await Promise.allSettled([
        fetch(
          `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=5&countrycodes=in&q=${encodeURIComponent(candidate)}`,
          { headers: { 'User-Agent': 'HostTechPGApp/1.0 (https://hosttechbackend.vercel.app)', Accept: 'application/json' } }
        ),
        fetch(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(candidate)}&limit=5`,
          { headers: { Accept: 'application/json' } }
        ),
      ]);

      if (nomResp.status === 'fulfilled' && nomResp.value.ok) {
        const nomJson = await nomResp.value.json();
        if (Array.isArray(nomJson)) {
          nomJson.forEach((rec) => addResult(parseNominatimRecord(rec)));
        }
      }
      if (phoResp.status === 'fulfilled' && phoResp.value.ok) {
        const phoJson = await phoResp.value.json();
        if (Array.isArray(phoJson?.features)) {
          phoJson.features
            .filter((f: any) => !f?.properties?.countrycode || f.properties.countrycode.toLowerCase() === 'in')
            .forEach((feat: any) => addResult(parsePhotonFeature(feat)));
        }
      }

      if (collected.length > 0) break;
    } catch {
      // Try next candidate
    }
  }

  return collected.slice(0, 6);
}

export async function reverseGeocodeCoordinates(
  lat: number,
  lng: number
): Promise<LocationSuggestion | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  try {
    const resp = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&lat=${lat}&lon=${lng}`,
      { headers: { 'User-Agent': 'HostTechPGApp/1.0 (https://hosttechbackend.vercel.app)', Accept: 'application/json' } }
    );
    if (resp.ok) {
      const data = await resp.json();
      const parsed = parseNominatimRecord(data);
      if (parsed) return parsed;
    }
  } catch {
    // Ignore reverse lookup failure
  }
  return null;
}

/**
 * Normalizes optional map coordinates and Google Maps URL from request payloads.
 */
export function normalizeLocationFields(input: {
  latitude?: unknown;
  longitude?: unknown;
  mapUrl?: unknown;
}): NormalizedLocation {
  const latRaw = input?.latitude;
  const lngRaw = input?.longitude;
  const lat = latRaw !== undefined && latRaw !== null && latRaw !== '' ? Number(latRaw) : NaN;
  const lng = lngRaw !== undefined && lngRaw !== null && lngRaw !== '' ? Number(lngRaw) : NaN;

  const hasValidCoords =
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180;

  const rawMapUrl = typeof input?.mapUrl === 'string' ? input.mapUrl.trim() : '';
  const safeMapUrl = /^https?:\/\//i.test(rawMapUrl) ? rawMapUrl : undefined;

  if (!hasValidCoords) {
    return safeMapUrl ? { mapUrl: safeMapUrl } : {};
  }

  const roundedLat = Number(lat.toFixed(7));
  const roundedLng = Number(lng.toFixed(7));
  return {
    latitude: roundedLat,
    longitude: roundedLng,
    mapUrl: safeMapUrl || `https://www.google.com/maps/search/?api=1&query=${roundedLat},${roundedLng}`,
  };
}
