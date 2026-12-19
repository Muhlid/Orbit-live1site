// Vercel Serverless Function: /api/flights.js
const IF_BASE = "https://api.infiniteflight.com/public/v2";
const CACHE_DURATION_MS = 4.5 * 60 * 1000; // 4.5 dakika sunucu önbelleği

// Sunucu belleğinde tutulan önbellekler (Tüm ziyaretçiler paylaşır, ban riskini önler)
let mainCache = { timestamp: 0, payload: null };
let routeCache = new Map(); // flightId -> { origin, dest, waypoints, destCoords, updatedAt }
let aircraftMapCache = { timestamp: 0, map: {} };

// Popüler meydanlar (FPL girmeyen uçakların koordinattan havalimanı tespiti için)
const MAJOR_AIRPORTS = {
    KJFK: [40.6413, -73.7781], KLAX: [33.9416, -118.4085], EGLL: [51.4700, -0.4543],
    OMDB: [25.2532, 55.3657], EDDF: [50.0379, 8.5622], RJTT: [35.5494, 139.7798],
    LFPG: [49.0097, 2.5479], KORD: [41.9742, -87.9073], LTFM: [41.2753, 28.7519],
    EHAM: [52.3105, 4.7683], LEMD: [40.4983, -3.5676], WSSS: [1.3644, 103.9915],
    VHHH: [22.3080, 113.9185], CYYZ: [43.6777, -79.6248], YSSY: [-33.9399, 151.1753],
    SBGR: [-23.4356, -46.4731], KSFO: [37.6213, -122.3790], KATL: [33.6407, -84.4277],
    KDEN: [39.8561, -104.6737], KDFW: [32.8998, -97.0403], KMIA: [25.7959, -80.2870],
    EGKK: [51.1537, -0.1821], EIDW: [53.4264, -6.2499], LSZH: [47.4582, 8.5555],
    LOWW: [48.1103, 16.5697], LIRF: [41.8003, 12.2389], LTFJ: [40.8986, 29.3092],
    LTAI: [36.8987, 30.8005], OTHH: [25.2731, 51.6081], RCTP: [25.0797, 121.2342],
    RKSI: [37.4602, 126.4407], ZBAA: [40.0799, 116.6031], VIDP: [28.5562, 77.1000]
};

function haversineNM(lat1, lon1, lat2, lon2) {
    const toRad = d => (d * Math.PI) / 180;
    const R = 3440.065;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function findNearestAirport(lat, lon, maxNm = 18) {
    if (lat == null || lon == null) return null;
    let best = null;
    let bestDist = maxNm;
    for (const [icao, [aLat, aLon]] of Object.entries(MAJOR_AIRPORTS)) {
        const d = haversineNM(lat, lon, aLat, aLon);
        if (d < bestDist) {
            bestDist = d;
            best = icao;
        }
    }
    return best;
}

async function ifFetch(path, apiKey, options = {}) {
    const sep = path.includes("?") ? "&" : "?";
    const url = `${IF_BASE}${path}${sep}apikey=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
        ...options,
        headers: {
            "Accept": "application/json",
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });
    if (!res.ok) return null;
    return res.json();
}

async function getAircraftNames(apiKey) {
    if (Date.now() - aircraftMapCache.timestamp < 3600 * 1000 && Object.keys(aircraftMapCache.map).length > 0) {
        return aircraftMapCache.map;
    }
    const data = await ifFetch("/aircraft", apiKey);
    if (data && Array.isArray(data.result)) {
        const map = {};
        data.result.forEach(ac => { map[ac.id] = ac.name; });
        aircraftMapCache = { timestamp: Date.now(), map };
        return map;
    }
    return aircraftMapCache.map;
}

function parseFlightPlanResponse(fpJson) {
    if (!fpJson || !fpJson.result) return null;
    const res = fpJson.result;
    const items = Array.isArray(res.flightPlanItems) ? res.flightPlanItems
                : Array.isArray(res.waypoints) ? res.waypoints : [];

    let origin = res.departureAirport || res.originAirport || res.origin || null;
    let dest = res.arrivalAirport || res.destinationAirport || res.destination || null;
    const waypoints = [];
    let destCoords = null;

    items.forEach((item, idx) => {
        const ident = (item.name || item.identifier || item.ident || "").trim().toUpperCase();
        const loc = item.location || {};
        const lat = item.latitude ?? loc.latitude ?? null;
        const lon = item.longitude ?? loc.longitude ?? null;

        if (ident) {
            waypoints.push({ name: ident, latitude: lat, longitude: lon });
        }
        if (idx === 0 && !origin && ident.length === 4) {
            origin = ident;
        }
        if (idx === items.length - 1 && ident.length === 4) {
            if (!dest) dest = ident;
            if (lat != null && lon != null) destCoords = [Number(lat), Number(lon)];
        }
    });

    return {
        origin: origin || "N/A",
        dest: dest || "N/A",
        waypoints,
        destCoords
    };
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.status(200).end();

    const apiKey = process.env.IF_API_KEY;
    if (!apiKey) {
        return res.status(500).json({ error: "IF_API_KEY environment variable is missing on Vercel." });
    }

    const action = req.query.action || "";

    try {
        // 1. TEKİL VEYA TOPLU UÇUŞ PLANI (DEP / ARR / WAYPOINTS)
        if (action === "batch_routes" || action === "flightplan") {
            let list = [];
            if (req.method === "POST" && Array.isArray(req.body)) {
                list = req.body.slice(0, 35);
            } else if (req.query.sessionId && req.query.flightId) {
                list = [{ sessionId: req.query.sessionId, flightId: req.query.flightId }];
            }

            const results = await Promise.all(list.map(async (item) => {
                const cached = routeCache.get(item.flightId);
                if (cached && Date.now() - cached.updatedAt < CACHE_DURATION_MS) {
                    return { flightId: item.flightId, ...cached };
                }

                const fpData = await ifFetch(`/sessions/${item.sessionId}/flights/${item.flightId}/flightplan`, apiKey);
                const parsed = parseFlightPlanResponse(fpData);
                if (parsed) {
                    const entry = { ...parsed, updatedAt: Date.now() };
                    routeCache.set(item.flightId, entry);
                    return { flightId: item.flightId, ...entry };
                }
                return { flightId: item.flightId, origin: "N/A", dest: "N/A", waypoints: [], destCoords: null };
            }));

            return res.status(200).json(results);
        }

        // 2. ATIS BİLGİSİ
        if (action === "atis") {
            const { sessionId, icao } = req.query;
            if (!sessionId || !icao) return res.status(400).json({ error: "Missing sessionId or icao" });
            const atisData = await ifFetch(`/sessions/${sessionId}/airport/${encodeURIComponent(icao)}/atis`, apiKey);
            return res.status(200).json(atisData || { errorCode: 1, result: null });
        }

        // 3. PİLOT İSTATİSTİKLERİ
        if (action === "stats") {
            const { userId, username } = req.query;
            const body = userId ? { userIds: [userId] } : { discourseNames: [username] };
            const statsData = await ifFetch("/users", apiKey, {
                method: "POST",
                body: JSON.stringify(body)
            });
            return res.status(200).json(statsData || { result: [] });
        }

        // 4. SUPABASE AUTO-PIREP LOGBOOK
        if (action === "career") {
            const sbUrl = process.env.SUPABASE_URL;
            const sbKey = process.env.SUPABASE_KEY;
            if (!sbUrl || !sbKey) return res.status(200).json({ result: [] });

            if (req.method === "GET") {
                const user = req.query.username || "";
                const r = await fetch(`${sbUrl}/rest/v1/flight_logs?username=ilike.${encodeURIComponent(user)}&order=created_at.desc&limit=30`, {
                    headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` }
                });
                const rows = r.ok ? await r.json() : [];
                return res.status(200).json({ result: rows });
            }

            if (req.method === "POST") {
                const r = await fetch(`${sbUrl}/rest/v1/flight_logs`, {
                    method: "POST",
                    headers: {
                        apikey: sbKey,
                        Authorization: `Bearer ${sbKey}`,
                        "Content-Type": "application/json",
                        Prefer: "return=minimal"
                    },
                    body: JSON.stringify(req.body)
                });
                return res.status(r.ok ? 201 : 400).json({ ok: r.ok });
            }
        }

        // 5. ANA UÇUŞ & ATC VERİSİ (4.5 DAKİKALIK GLOBAL CACHE)
        if (mainCache.payload && Date.now() - mainCache.timestamp < CACHE_DURATION_MS) {
            return res.status(200).json(mainCache.payload);
        }

        const [sessionsData, acMap] = await Promise.all([
            ifFetch("/sessions", apiKey),
            getAircraftNames(apiKey)
        ]);

        const sessions = (sessionsData && Array.isArray(sessionsData.result)) ? sessionsData.result : [];
        let allFlights = [];
        let allAtc = [];

        await Promise.all(sessions.map(async (srv) => {
            const [flRes, atcRes] = await Promise.all([
                ifFetch(`/sessions/${srv.id}/flights`, apiKey),
                ifFetch(`/sessions/${srv.id}/atc`, apiKey)
            ]);

            if (flRes && Array.isArray(flRes.result)) {
                flRes.result.forEach(f => {
                    const cachedRoute = routeCache.get(f.flightId);
                    let origin = cachedRoute ? cachedRoute.origin : "Loading";
                    let dest = cachedRoute ? cachedRoute.dest : "Loading";

                    // Eğer uçuş planı henüz yoksa ve uçak bir meydanda yerde/alçakta ise yakın meydanı yakala
                    if ((origin === "Loading" || origin === "N/A") && (f.altitude || 0) < 3500) {
                        const nearIcao = findNearestAirport(f.latitude, f.longitude, 15);
                        if (nearIcao) {
                            if ((f.speed || 0) < 80) origin = nearIcao;
                            else dest = nearIcao;
                        }
                    }

                    allFlights.push({
                        ...f,
                        sessionId: srv.id,
                        serverName: srv.name,
                        aircraftName: f.aircraftName || acMap[f.aircraftId] || "Unknown Aircraft",
                        liveryName: f.liveryName || "Standard",
                        originAirport: origin,
                        destinationAirport: dest,
                        waypoints: cachedRoute ? cachedRoute.waypoints : [],
                        destCoords: cachedRoute ? cachedRoute.destCoords : null
                    });
                });
            }

            if (atcRes && Array.isArray(atcRes.result)) {
                atcRes.result.forEach(a => {
                    allAtc.push({
                        ...a,
                        sessionId: srv.id,
                        serverName: srv.name
                    });
                });
            }
        }));

        const payload = { result: allFlights, atc: allAtc, cachedAt: Date.now() };
        mainCache = { timestamp: Date.now(), payload };
        return res.status(200).json(payload);

    } catch (err) {
        console.error("API Error:", err);
        return res.status(500).json({ error: "Internal Server Error" });
    }
}
