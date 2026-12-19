// Vercel Serverless Function: /api/flight.js — Infinite Flight Live API v3 + OAuth2 + Supabase
const IF_V3_BASE = "https://api.infiniteflight.com/public/v3";
const IF_V2_BASE = "https://api.infiniteflight.com/public/v2";
const IF_TOKEN_URL = "https://api.infiniteflight.com/auth/v2/connect/token";

const CACHE_DURATION_MS = 4.5 * 60 * 1000;
const ORG_CACHE_TTL_MS = 90 * 1000; // 5/min rate-limit koruması için minimum 90 sn önbellek

let s2sTokenCache = { token: null, expiresAt: 0 };
let mainCache = { timestamp: 0, payload: null };
let routeCache = new Map();
let aircraftMapCache = { timestamp: 0, map: {} };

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
    EGCC: [53.3537, -2.2750], EDDM: [48.3537, 11.7750], LEBL: [41.2974, 2.0833],
    LPPT: [38.7742, -9.1342], LIMC: [45.6301, 8.7255], EKCH: [55.6180, 12.6508],
    ENGM: [60.1976, 11.1004], ESSA: [59.6498, 17.9238], EFHK: [60.3172, 24.9633],
    LGAV: [37.9364, 23.9445], OEJN: [21.6796, 39.1565], OERK: [24.9576, 46.6988],
    OMAA: [24.4330, 54.6511], LLBG: [32.0055, 34.8854], HECA: [30.1219, 31.4056],
    FAOR: [-26.1367, 28.2411], VABB: [19.0896, 72.8656], VTBS: [13.6900, 100.7501],
    WMKK: [2.7456, 101.7099], WIII: [-6.1256, 106.6558], RPLL: [14.5086, 121.0198],
    ZSPD: [31.1443, 121.8083], ZGGG: [23.3924, 113.2988], RJAA: [35.7720, 140.3929],
    YMML: [-37.6690, 144.8410], NZAA: [-37.0082, 174.7850]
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

// Server-to-Server v3 Token Alıcı (30 dk cache)
async function getServerV3Token() {
    if (s2sTokenCache.token && Date.now() < s2sTokenCache.expiresAt) {
        return s2sTokenCache.token;
    }
    const clientId = process.env.IF_CLIENT_ID;
    const clientSecret = process.env.IF_CLIENT_SECRET;
    if (!clientId || !clientSecret) return null;

    try {
        const params = new URLSearchParams({
            grant_type: "client_credentials",
            client_id: clientId,
            client_secret: clientSecret
        });
        const res = await fetch(IF_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString()
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data && data.access_token) {
            const ttlMs = Math.max(60, (data.expires_in || 1800) - 120) * 1000;
            s2sTokenCache = {
                token: data.access_token,
                expiresAt: Date.now() + ttlMs
            };
            return data.access_token;
        }
    } catch (e) {
        console.error("S2S Token Error:", e);
    }
    return null;
}

// v3 Öncelikli, Onay Beklerken v2 Yedekli API İstek Yardımcısı
async function ifPublicFetch(path, options = {}) {
    const v3Token = await getServerV3Token();
    if (v3Token) {
        const res = await fetch(`${IF_V3_BASE}${path}`, {
            ...options,
            headers: {
                "Accept": "application/json",
                "Content-Type": "application/json",
                "Authorization": `Bearer ${v3Token}`,
                ...(options.headers || {})
            }
        });
        if (res.ok) return res.json();
    }

    // S2S henüz onaylanmadıysa veya token yoksa mevcut IF_API_KEY ile v2 fallback
    const legacyKey = process.env.IF_API_KEY;
    if (!legacyKey) return null;
    const sep = path.includes("?") ? "&" : "?";
    const resV2 = await fetch(`${IF_V2_BASE}${path}${sep}apikey=${encodeURIComponent(legacyKey)}`, {
        ...options,
        headers: {
            "Accept": "application/json",
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });
    if (!resV2.ok) return null;
    return resV2.json();
}

// Kullanıcı OAuth2 Bearer Token ile v3 Live API Çağrısı
async function ifUserV3Fetch(path, userToken) {
    const res = await fetch(`${IF_V3_BASE}${path}`, {
        headers: {
            "Accept": "application/json",
            "Authorization": `Bearer ${userToken}`
        }
    });
    const status = res.status;
    let json = null;
    try { json = await res.json(); } catch (e) {}
    return { ok: res.ok, status, data: json };
}

async function getAircraftNames() {
    if (Date.now() - aircraftMapCache.timestamp < 3600 * 1000 && Object.keys(aircraftMapCache.map).length > 0) {
        return aircraftMapCache.map;
    }
    const data = await ifPublicFetch("/aircraft");
    if (data && Array.isArray(data.result)) {
        const map = {};
        data.result.forEach(ac => { map[ac.id] = ac.name; });
        aircraftMapCache = { timestamp: Date.now(), map };
        return map;
    }
    return aircraftMapCache.map;
}

function parseFlightPlanObj(fpInfo) {
    if (!fpInfo) return null;
    const res = fpInfo.result ? fpInfo.result : fpInfo;
    const items = Array.isArray(res) ? res
                : Array.isArray(res.flightPlanItems) ? res.flightPlanItems : [];

    const waypoints = [];
    let origin = res.departureAirport || res.originAirport || null;
    let dest = res.arrivalAirport || res.destinationAirport || null;
    let destCoords = null;

    const extractItems = (list) => {
        list.forEach(item => {
            if (!item) return;
            const ident = (item.name || item.identifier || "").toString().trim().toUpperCase();
            const loc = item.location || {};
            const lat = item.latitude ?? loc.latitude ?? null;
            const lon = item.longitude ?? loc.longitude ?? null;

            if (ident) {
                waypoints.push({ name: ident, latitude: lat, longitude: lon });
            }
            if (Array.isArray(item.children) && item.children.length > 0) {
                extractItems(item.children);
            }
        });
    };

    extractItems(items);

    if (waypoints.length === 0 && Array.isArray(res.waypoints)) {
        res.waypoints.forEach(w => {
            if (w) waypoints.push({ name: String(w).toUpperCase(), latitude: null, longitude: null });
        });
    }

    if (waypoints.length > 0) {
        const first = waypoints[0];
        const last = waypoints[waypoints.length - 1];
        if (!origin && first && /^[A-Z0-9]{4}$/.test(first.name)) origin = first.name;
        if (!dest && last && /^[A-Z0-9]{4}$/.test(last.name) && waypoints.length > 1) dest = last.name;
        if (last && last.latitude != null && last.longitude != null) {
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

async function fetchBulkFlightPlans(sessionId, flightIds) {
    const uniqueIds = [...new Set(flightIds)].filter(Boolean).slice(0, 10);
    if (!sessionId || uniqueIds.length === 0) return [];

    // Önce v3 POST /sessions/{sessionId}/flights/flightplans dene
    const v3Token = await getServerV3Token();
    if (v3Token) {
        const res = await fetch(`${IF_V3_BASE}/sessions/${sessionId}/flights/flightplans`, {
            method: "POST",
            headers: {
                "Accept": "application/json",
                "Content-Type": "application/json",
                "Authorization": `Bearer ${v3Token}`
            },
            body: JSON.stringify({ flightIds: uniqueIds })
        });
        if (res.ok) {
            const data = await res.json();
            if (data && Array.isArray(data.result)) {
                return uniqueIds.map((fId, idx) => {
                    const parsed = parseFlightPlanObj(data.result[idx]);
                    if (parsed) {
                        const entry = { ...parsed, updatedAt: Date.now() };
                        routeCache.set(fId, entry);
                        return { flightId: fId, ...entry };
                    }
                    return { flightId: fId, origin: "N/A", dest: "N/A", waypoints: [], destCoords: null };
                });
            }
        }
    }

    // Fallback: Tekil flightplan endpoint
    return Promise.all(uniqueIds.map(async (fId) => {
        const fpData = await ifPublicFetch(`/sessions/${sessionId}/flights/${fId}/flightplan`);
        const parsed = parseFlightPlanObj(fpData);
        if (parsed) {
            const entry = { ...parsed, updatedAt: Date.now() };
            routeCache.set(fId, entry);
            return { flightId: fId, ...entry };
        }
        return { flightId: fId, origin: "N/A", dest: "N/A", waypoints: [], destCoords: null };
    }));
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") return res.status(200).end();

    const action = req.query.action || "";

    try {
        // 0. PUBLIC CLIENT CONFIG (Frontend OAuth2 PKCE için Client ID döner)
        if (action === "auth_config") {
            return res.status(200).json({
                clientId: process.env.IF_CLIENT_ID || ""
            });
        }

        // 1. OAUTH2 TOKEN EXCHANGE & REFRESH (Confidential Client Secret Sunucuda Güvende Kalır)
        if (action === "oauth_token" && req.method === "POST") {
            const clientId = process.env.IF_CLIENT_ID;
            const clientSecret = process.env.IF_CLIENT_SECRET;
            if (!clientId || !clientSecret) {
                return res.status(500).json({ error: "IF_CLIENT_ID or IF_CLIENT_SECRET not configured on server." });
            }

            const { grant_type, code, redirect_uri, code_verifier, refresh_token } = req.body || {};
            const params = new URLSearchParams({
                grant_type: grant_type || "authorization_code",
                client_id: clientId,
                client_secret: clientSecret
            });

            if (grant_type === "refresh_token") {
                params.set("refresh_token", refresh_token || "");
            } else {
                params.set("code", code || "");
                params.set("redirect_uri", redirect_uri || "");
                params.set("code_verifier", code_verifier || "");
            }

            const tokenRes = await fetch(IF_TOKEN_URL, {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: params.toString()
            });
            const tokenData = await tokenRes.json();
            return res.status(tokenRes.status).json(tokenData);
        }

        // 2. LIVE ORGANIZATIONS (Rate-Limit Korumalı + Supabase Cache)
        if (action === "organizations") {
            const authHeader = req.headers.authorization || "";
            const userToken = authHeader.replace(/^Bearer\s+/i, "").trim();
            if (!userToken) {
                return res.status(401).json({ error: "Missing user OAuth2 access token." });
            }

            const userKey = (req.query.userKey || "default_user").toLowerCase();
            const forceSync = req.query.force === "1";
            const sbUrl = process.env.SUPABASE_URL;
            const sbKey = process.env.SUPABASE_KEY;

            // Supabase önbelleğini kontrol et (5/min limitini korumak için 90 sn içinde tekrar API'ye vurmaz)
            if (!forceSync && sbUrl && sbKey) {
                try {
                    const cacheRes = await fetch(`${sbUrl}/rest/v1/org_cache?user_key=eq.${encodeURIComponent(userKey)}&select=payload,updated_at`, {
                        headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` }
                    });
                    if (cacheRes.ok) {
                        const rows = await cacheRes.json();
                        if (rows && rows.length > 0) {
                            const ageMs = Date.now() - new Date(rows[0].updated_at).getTime();
                            if (ageMs < ORG_CACHE_TTL_MS && rows[0].payload) {
                                return res.status(200).json({ ...rows[0].payload, fromCache: true });
                            }
                        }
                    }
                } catch (e) {}
            }

            // 1. İstek: Kullanıcının organizasyonlarını çek
            const orgsResp = await ifUserV3Fetch("/live/organizations", userToken);
            if (!orgsResp.ok) {
                return res.status(orgsResp.status).json({
                    error: orgsResp.status === 429
                        ? "Rate limit (5 req/min) reached. Please wait 60 seconds."
                        : "Failed to fetch Live Organizations. Token may be expired."
                });
            }

            const orgs = (orgsResp.data && Array.isArray(orgsResp.data.result)) ? orgsResp.data.result : [];
            const acMap = await getAircraftNames();
            const enrichedOrgs = [];

            // İlk 2 organizasyonun detaylarını çek (5/min limitini aşmamak için kontrollü)
            for (const org of orgs.slice(0, 2)) {
                const [membersResp, aircraftResp, schedulesResp] = await Promise.all([
                    ifUserV3Fetch(`/live/organizations/${org.id}/members`, userToken),
                    ifUserV3Fetch(`/live/organizations/${org.id}/aircraft`, userToken),
                    ifUserV3Fetch(`/live/organizations/${org.id}/schedules?page=1&pageSize=50`, userToken)
                ]);

                const members = (membersResp.ok && Array.isArray(membersResp.data?.result)) ? membersResp.data.result : [];
                const rawAircraft = (aircraftResp.ok && Array.isArray(aircraftResp.data?.result)) ? aircraftResp.data.result : [];
                const schedules = (schedulesResp.ok && Array.isArray(schedulesResp.data?.result?.items))
                    ? schedulesResp.data.result.items : [];

                const aircraft = rawAircraft.map(ac => ({
                    ...ac,
                    modelName: acMap[ac.aircraftId] || "Fleet Aircraft"
                }));

                enrichedOrgs.push({
                    ...org,
                    members,
                    aircraft,
                    schedules
                });
            }

            const finalPayload = { organizations: enrichedOrgs, syncedAt: Date.now() };

            // Supabase'e önbellek olarak yaz
            if (sbUrl && sbKey) {
                fetch(`${sbUrl}/rest/v1/org_cache`, {
                    method: "POST",
                    headers: {
                        apikey: sbKey,
                        Authorization: `Bearer ${sbKey}`,
                        "Content-Type": "application/json",
                        Prefer: "resolution=merge-duplicates,return=minimal"
                    },
                    body: JSON.stringify({
                        user_key: userKey,
                        payload: finalPayload,
                        updated_at: new Date().toISOString()
                    })
                }).catch(() => {});
            }

            return res.status(200).json(finalPayload);
        }

        // 3. TEKİL VEYA TOPLU UÇUŞ PLANI
        if (action === "batch_routes" || action === "flightplan") {
            let items = [];
            if (req.method === "POST" && Array.isArray(req.body)) {
                items = req.body.slice(0, 20);
            } else if (req.query.sessionId && req.query.flightId) {
                items = [{ sessionId: req.query.sessionId, flightId: req.query.flightId }];
            }

            const results = [];
            const bySession = {};

            items.forEach(it => {
                const cached = routeCache.get(it.flightId);
                if (cached && Date.now() - cached.updatedAt < CACHE_DURATION_MS) {
                    results.push({ flightId: it.flightId, ...cached });
                } else if (it.sessionId && it.flightId) {
                    if (!bySession[it.sessionId]) bySession[it.sessionId] = [];
                    bySession[it.sessionId].push(it.flightId);
                }
            });

            for (const [sId, fIds] of Object.entries(bySession)) {
                for (let i = 0; i < fIds.length; i += 10) {
                    const chunk = fIds.slice(i, i + 10);
                    const chunkRes = await fetchBulkFlightPlans(sId, chunk);
                    results.push(...chunkRes);
                }
            }

            return res.status(200).json(results);
        }

        // 4. ATIS BİLGİSİ
        if (action === "atis") {
            const { sessionId, icao } = req.query;
            if (!sessionId || !icao) return res.status(400).json({ error: "Missing sessionId or icao" });
            const atisData = await ifPublicFetch(`/sessions/${sessionId}/airport/${encodeURIComponent(icao)}/atis`);
            return res.status(200).json(atisData || { errorCode: 1, result: null });
        }

        // 5. METAR YEDEK
        if (action === "metar") {
            const icao = (req.query.icao || "").trim().toUpperCase();
            if (icao.length !== 4) return res.status(400).json({ error: "Invalid ICAO" });
            const r = await fetch(`https://metar.vatsim.net/${icao}`);
            const text = r.ok ? await r.text() : "";
            return res.status(200).json({ metar: text.trim() || null });
        }

        // 6. PİLOT İSTATİSTİKLERİ
        if (action === "stats") {
            const { userId, username } = req.query;
            const body = userId ? { userIds: [userId] } : { discourseNames: [username] };
            const statsData = await ifPublicFetch("/users", {
                method: "POST",
                body: JSON.stringify(body)
            });
            return res.status(200).json(statsData || { result: [] });
        }

        // 7. SUPABASE AUTO-PIREP LOGBOOK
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

        // 8. ANA UÇUŞ & ATC VERİSİ (4.5 DAKİKALIK GLOBAL CACHE)
        if (mainCache.payload && Date.now() - mainCache.timestamp < CACHE_DURATION_MS) {
            return res.status(200).json(mainCache.payload);
        }

        const [sessionsData, acMap] = await Promise.all([
            ifPublicFetch("/sessions"),
            getAircraftNames()
        ]);

        const sessions = (sessionsData && Array.isArray(sessionsData.result)) ? sessionsData.result : [];
        let allFlights = [];
        let allAtc = [];

        await Promise.all(sessions.map(async (srv) => {
            const [flRes, atcRes] = await Promise.all([
                ifPublicFetch(`/sessions/${srv.id}/flights`),
                ifPublicFetch(`/sessions/${srv.id}/atc`)
            ]);

            if (flRes && Array.isArray(flRes.result)) {
                const priorityIds = flRes.result
                    .filter(f => !routeCache.has(f.flightId) && (f.altitude || 0) < 15000)
                    .slice(0, 10)
                    .map(f => f.flightId);

                if (priorityIds.length > 0) {
                    await fetchBulkFlightPlans(srv.id, priorityIds);
                }

                flRes.result.forEach(f => {
                    const cachedRoute = routeCache.get(f.flightId);
                    let origin = cachedRoute ? cachedRoute.origin : "N/A";
                    let dest = cachedRoute ? cachedRoute.dest : "N/A";

                    if (origin === "N/A" && dest === "N/A" && (f.altitude || 0) < 14000) {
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
                        aircraftName: acMap[f.aircraftId] || "Unknown Aircraft",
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
