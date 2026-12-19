// Vercel Serverless Function: /api/flights.js
const IF_BASE = "https://api.infiniteflight.com/public/v2";
const CACHE_DURATION_MS = 4.5 * 60 * 1000;

let mainCache = { timestamp: 0, payload: null };
let routeCache = new Map();
let aircraftMapCache = { timestamp: 0, map: {} };

// Küresel ana havalimanları (Anında DEP/ARR ve ATC Ops eşleştirmesi için)
const GLOBAL_AIRPORTS = {
    KJFK: [40.6413, -73.7781], KLAX: [33.9416, -118.4085], EGLL: [51.4700, -0.4543],
    OMDB: [25.2532, 55.3657], EDDF: [50.0379, 8.5622], RJTT: [35.5494, 139.7798],
    LFPG: [49.0097, 2.5479], KORD: [41.9742, -87.9073], LTFM: [41.2753, 28.7519],
    EHAM: [52.3105, 4.7683], LEMD: [40.4983, -3.5676], WSSS: [1.3644, 103.9915],
    VHHH: [22.3080, 113.9185], CYYZ: [43.6777, -79.6248], YSSY: [-33.9399, 151.1753],
    SBGR: [-23.4356, -46.4731], KSFO: [37.6213, -122.3790], KATL: [33.6407, -84.4277],
    KDEN: [39.8561, -104.6737], KDFW: [32.8998, -97.0403], KMIA: [25.7959, -80.2870],
    EGKK: [51.1537, -0.1821], EIDW: [53.4264, -6.2499], LSZH: [47.4582, 8.5555],
    LOWW: [48.1103, 16.5697], LIRF: [41.8003, 12.2389], LTBA: [40.9769, 28.8146],
    LTFJ: [40.8986, 29.3092], LTAI: [36.8987, 30.8005], OTHH: [25.2731, 51.6081],
    RCTP: [25.0797, 121.2342], RKSI: [37.4602, 126.4407], ZBAA: [40.0799, 116.6031],
    VIDP: [28.5562, 77.1000], KLAS: [36.0840, -115.1537], KSEA: [47.4502, -122.3088],
    KBOS: [42.3656, -71.0096], KEWR: [40.6895, -74.1745], KPHX: [33.4342, -112.0116],
    KIAH: [29.9902, -95.3368], KMCO: [28.4312, -81.3081], KMSP: [44.8848, -93.2223],
    KDTW: [42.2162, -83.3554], KPHL: [39.8744, -75.2424], KSLC: [40.7899, -111.9791],
    KSAN: [32.7338, -117.1933], KTPA: [27.9755, -82.5332], KDCA: [38.8512, -77.0402],
    KIAD: [38.9531, -77.4565], CYVR: [49.1967, -123.1815], CYUL: [45.4706, -73.7408],
    MMMX: [19.4361, -99.0719], SCEL: [-33.3930, -70.7858], SAEZ: [-34.8222, -58.5358],
    SKBO: [4.7016, -74.1469], SPJC: [-12.0219, -77.1143], EGCC: [53.3537, -2.2750],
    EGPH: [55.9508, -3.3615], EDDM: [48.3537, 11.7750], EDDL: [51.2895, 6.7668],
    EDDB: [52.3667, 13.5033], EDDH: [53.6304, 9.9882], LEBL: [41.2974, 2.0833],
    LPPT: [38.7742, -9.1342], LIMC: [45.6301, 8.7255], EKCH: [55.6180, 12.6508],
    ENGM: [60.1976, 11.1004], ESSA: [59.6498, 17.9238], EFHK: [60.3172, 24.9633],
    EPWA: [52.1672, 20.9679], LKPR: [50.1008, 14.2600], LHBP: [47.4385, 19.2523],
    LGAV: [37.9364, 23.9445], LTAC: [40.1281, 32.9951], LTBJ: [38.2924, 27.1570],
    OEJN: [21.6796, 39.1565], OERK: [24.9576, 46.6988], OMAA: [24.4330, 54.6511],
    OBBI: [26.2708, 50.6336], OOMS: [23.5933, 58.2844], LLBG: [32.0055, 34.8854],
    HECA: [30.1219, 31.4056], FAOR: [-26.1367, 28.2411], FACT: [-33.9715, 18.6021],
    GMMN: [33.3675, -7.5898], VABB: [19.0896, 72.8656], VOBL: [13.1986, 77.7066],
    VOMM: [12.9941, 80.1709], VTBS: [13.6900, 100.7501], WMKK: [2.7456, 101.7099],
    WIII: [-6.1256, 106.6558], RPLL: [14.5086, 121.0198], ZSPD: [31.1443, 121.8083],
    ZGGG: [23.3924, 113.2988], ZGSZ: [22.6393, 113.8107], RJAA: [35.7720, 140.3929],
    RJBB: [34.4320, 135.2304], RJCC: [42.7752, 141.6923], RJFF: [33.5859, 130.4507],
    YMML: [-37.6690, 144.8410], YBBN: [-27.3942, 153.1218], YPPH: [-31.9385, 115.9672],
    NZAA: [-37.0082, 174.7850]
};

function haversineNM(lat1, lon1, lat2, lon2) {
    const toRad = d => (d * Math.PI) / 180;
    const R = 3440.065;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function findNearestAirport(lat, lon, maxNm = 35) {
    if (lat == null || lon == null) return null;
    let best = null;
    let bestDist = maxNm;
    for (const [icao, [aLat, aLon]] of Object.entries(GLOBAL_AIRPORTS)) {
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

// Infinite Flight v2 Flight Plan yanıtındaki tüm olası alanları ayrıştırır
function parseFlightPlanResponse(fpJson) {
    if (!fpJson || !fpJson.result) return null;
    const res = fpJson.result;

    // Uçuş planı bazen doğrudan dizi, bazen res.flightPlanItems içinde gelir
    const rawItems = Array.isArray(res) ? res
                   : Array.isArray(res.flightPlanItems) ? res.flightPlanItems
                   : Array.isArray(res.waypoints) ? res.waypoints : [];

    let origin = res.departureAirport || res.originAirport || res.origin || res.departure || null;
    let dest = res.arrivalAirport || res.destinationAirport || res.destination || res.arrival || null;
    const waypoints = [];
    let destCoords = null;

    const flattenItems = (list) => {
        list.forEach(item => {
            if (!item) return;
            const ident = (item.name || item.identifier || item.ident || item.icao || "").toString().trim().toUpperCase();
            const loc = item.location || {};
            const lat = item.latitude ?? loc.latitude ?? null;
            const lon = item.longitude ?? loc.longitude ?? null;

            if (ident) {
                waypoints.push({ name: ident, latitude: lat, longitude: lon });
            }
            if (Array.isArray(item.children) && item.children.length > 0) {
                flattenItems(item.children);
            }
        });
    };

    flattenItems(rawItems);

    if (waypoints.length > 0) {
        const first = waypoints[0];
        const last = waypoints[waypoints.length - 1];
        if (!origin && first.name && /^[A-Z0-9]{4}$/.test(first.name)) {
            origin = first.name;
        }
        if (!dest && last.name && /^[A-Z0-9]{4}$/.test(last.name) && waypoints.length > 1) {
            dest = last.name;
        }
        if (last.latitude != null && last.longitude != null) {
            destCoords = [Number(last.latitude), Number(last.longitude)];
        }
    }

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
        // 1. TEKİL VEYA KÜÇÜK GRUP UÇUŞ PLANI
        if (action === "batch_routes" || action === "flightplan") {
            let list = [];
            if (req.method === "POST" && Array.isArray(req.body)) {
                list = req.body.slice(0, 15);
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
                if (parsed && (parsed.origin !== "N/A" || parsed.dest !== "N/A" || parsed.waypoints.length > 0)) {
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

        // 3. METAR YEDEK ENDPOINT
        if (action === "metar") {
            const icao = (req.query.icao || "").trim().toUpperCase();
            if (icao.length !== 4) return res.status(400).json({ error: "Invalid ICAO" });
            const r = await fetch(`https://metar.vatsim.net/${icao}`);
            const text = r.ok ? await r.text() : "";
            return res.status(200).json({ metar: text.trim() || null });
        }

        // 4. PİLOT İSTATİSTİKLERİ
        if (action === "stats") {
            const { userId, username } = req.query;
            const body = userId ? { userIds: [userId] } : { discourseNames: [username] };
            const statsData = await ifFetch("/users", apiKey, {
                method: "POST",
                body: JSON.stringify(body)
            });
            return res.status(200).json(statsData || { result: [] });
        }

        // 5. SUPABASE AUTO-PIREP LOGBOOK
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

        // 6. ANA UÇUŞ & ATC VERİSİ (4.5 DAKİKALIK GLOBAL CACHE)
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
                    let origin = cachedRoute ? cachedRoute.origin : "N/A";
                    let dest = cachedRoute ? cachedRoute.dest : "N/A";

                    // Havalimanı civarındaki (kalkış/iniş/taksi) uçakların meydanını sıfır ekstra istekle anında tespit et
                    if (origin === "N/A" && dest === "N/A" && (f.altitude || 0) < 12000) {
                        const nearIcao = findNearestAirport(f.latitude, f.longitude, 35);
                        if (nearIcao) {
                            if ((f.speed || 0) < 120 || (f.verticalSpeed || 0) >= 200) {
                                origin = nearIcao;
                            } else {
                                dest = nearIcao;
                            }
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
