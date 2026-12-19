const API_URL = "/api/flight";
const IF_AUTH_URL = "https://api.infiniteflight.com/auth/v2/connect/authorize";
const CACHE_TTL_MS = 20 * 1000; // 20s live telemetry refresh
const ROUTE_TTL_MS = 5 * 60 * 1000;
const ORG_CLIENT_COOLDOWN_MS = 60 * 1000;

const CACHE_KEYS = {
    MAIN: "orbitlive_cache_main_v6",
    ROUTES: "orbitlive_cache_routes_v6",
    ORGS: "orbitlive_cache_orgs_v6",
    OAUTH: "orbitlive_oauth_tokens_v1",
    PROFILE_PREFIX: "orbitlive_cache_prof_"
};

const AIRPORT_COORDS = {
    KJFK: [40.6413, -73.7781], KLAX: [33.9416, -118.4085], EGLL: [51.4700, -0.4543],
    OMDB: [25.2532, 55.3657], EDDF: [50.0379, 8.5622], RJTT: [35.5494, 139.7798],
    LFPG: [49.0097, 2.5479], KORD: [41.9742, -87.9073], LTFM: [41.2753, 28.7519],
    EHAM: [52.3105, 4.7683], LEMD: [40.4983, -3.5676], WSSS: [1.3644, 103.9915],
    VHHH: [22.3080, 113.9185], CYYZ: [43.6777, -79.6248], YSSY: [-33.9399, 151.1753],
    SBGR: [-23.4356, -46.4731], KSFO: [37.6213, -122.3790], KATL: [33.6407, -84.4277],
    KDEN: [39.8561, -104.6737], KDFW: [32.8998, -97.0403], KMIA: [25.7959, -80.2870],
    EGKK: [51.1537, -0.1821], EIDW: [53.4264, -6.2499], LSZH: [47.4582, 8.5555],
    LOWW: [48.1103, 16.5697], LIRF: [41.8003, 12.2389], LTBA: [40.9769, 28.8146],
    LTFJ: [40.8986, 29.3092], LTAI: [36.8987, 30.8005], OTHH: [25.2731, 51.6081]
};

let flightsData = [];
let atcData = [];
let activeTab = "expert";
let sortCol = "callsign";
let sortAsc = true;
let currentSelectedFlight = null;
let searchTimeout = null;
let leafletMap = null;
let currentGeneratedPlan = null;
let visibleFlightLimit = 100;
let lastOrgFetchAt = 0;
let activeFlightChips = new Set(["all"]);
let openAtcAccordions = new Set();
let isFetchingFlights = false;

function showToast(msg) {
    const el = document.getElementById("toast-banner");
    if (!el) return;
    el.innerText = msg;
    el.classList.remove("hidden");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add("hidden"), 3000);
}

function calculateDistanceNM(lat1, lon1, lat2, lon2) {
    const toRad = deg => (deg * Math.PI) / 180;
    const R_NM = 3440.065;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return Math.round(R_NM * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))));
}

function getCache(key, customTtl = CACHE_TTL_MS, allowExpired = false) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.timestamp) return null;
        const isExpired = (Date.now() - parsed.timestamp) > customTtl;
        if (isExpired && !allowExpired) {
            return null;
        }
        return { ...parsed, isExpired };
    } catch (e) {
        return null;
    }
}

function setCache(key, data) {
    try {
        localStorage.setItem(key, JSON.stringify({ timestamp: Date.now(), data }));
    } catch (e) {}
}

// =========================================================
// FLIGHT FILTER CHIPS (VERTICAL SPEED & AIRCRAFT TYPE)
// =========================================================
function toggleFlightChip(filterKey, btnEl) {
    if (filterKey === "all") {
        activeFlightChips.clear();
        activeFlightChips.add("all");
    } else {
        activeFlightChips.delete("all");
        if (activeFlightChips.has(filterKey)) {
            activeFlightChips.delete(filterKey);
        } else {
            if (filterKey === "widebody") activeFlightChips.delete("narrowbody");
            if (filterKey === "narrowbody") activeFlightChips.delete("widebody");

            const phaseFilters = ["approach", "climb", "cruise"];
            if (phaseFilters.includes(filterKey)) {
                phaseFilters.forEach(p => {
                    if (p !== filterKey) activeFlightChips.delete(p);
                });
            }
            activeFlightChips.add(filterKey);
        }
        if (activeFlightChips.size === 0) {
            activeFlightChips.add("all");
        }
    }

    document.querySelectorAll("#flight-filter-chips .filter-chip").forEach(chip => {
        const key = chip.getAttribute("data-filter");
        chip.classList.toggle("active", activeFlightChips.has(key));
    });

    visibleFlightLimit = 100;
    renderActiveTab();
}

function matchesFlightChips(f) {
    if (activeFlightChips.has("all")) return true;

    const ac = (f.aircraftName || "").toUpperCase();
    const alt = Number(f.altitude || 0);
    const spd = Number(f.speed || 0);
    const vs = Number(f.verticalSpeed || 0);
    const isWidebody = /(777|787|747|767|A350|A380|A330|A340|MD-11|DC-10|C-17|C-5)/.test(ac);

    if (activeFlightChips.has("widebody") && !isWidebody) return false;
    if (activeFlightChips.has("narrowbody") && isWidebody) return false;

    if (activeFlightChips.has("approach")) {
        const isDescending = alt > 100 && alt <= 10000 && spd > 60 && vs < -150;
        if (!isDescending) return false;
    }

    if (activeFlightChips.has("climb")) {
        const isClimbing = alt > 200 && alt <= 18000 && spd > 80 && vs > 300;
        if (!isClimbing) return false;
    }

    if (activeFlightChips.has("cruise") && alt < 28000) return false;

    if (activeFlightChips.has("has_plan")) {
        const orig = (f.originAirport || "").toUpperCase();
        const dest = (f.destinationAirport || "").toUpperCase();
        const hasWp = Array.isArray(f.waypoints) && f.waypoints.length > 0;
        const hasRoute = (orig && orig !== "N/A" && orig !== "LOADING") || (dest && dest !== "N/A" && dest !== "LOADING");
        if (!hasWp && !hasRoute) return false;
    }

    if (activeFlightChips.has("has_va")) {
        const vo = (f.virtualOrganization || "").trim().toLowerCase();
        if (!vo || vo === "-" || vo === "unknown" || vo === "none") return false;
    }

    return true;
}

// =========================================================
// OAUTH2 PKCE FLOW (INFINITE FLIGHT LIVE API v3)
// =========================================================
function generateRandomString(length = 64) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    const arr = new Uint8Array(length);
    crypto.getRandomValues(arr);
    return Array.from(arr, x => chars[x % chars.length]).join("");
}

async function generateCodeChallenge(verifier) {
    const data = new TextEncoder().encode(verifier);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

function getOAuthTokens() {
    try {
        return JSON.parse(localStorage.getItem(CACHE_KEYS.OAUTH) || "null");
    } catch (e) {
        return null;
    }
}

function saveOAuthTokens(tokenObj) {
    if (!tokenObj || !tokenObj.access_token) return;
    const saved = {
        access_token: tokenObj.access_token,
        refresh_token: tokenObj.refresh_token || (getOAuthTokens()?.refresh_token || ""),
        expires_at: Date.now() + ((tokenObj.expires_in || 1800) - 90) * 1000
    };
    localStorage.setItem(CACHE_KEYS.OAUTH, JSON.stringify(saved));
    updateOAuthUI();
}

function disconnectInfiniteFlightOAuth() {
    localStorage.removeItem(CACHE_KEYS.OAUTH);
    localStorage.removeItem(CACHE_KEYS.ORGS);
    updateOAuthUI();
    renderLiveOrganizations([]);
    showToast("Disconnected from Infinite Flight OAuth2");
}

function updateOAuthUI() {
    const tokens = getOAuthTokens();
    const discView = document.getElementById("oauth-disconnected-view");
    const connView = document.getElementById("oauth-connected-view");
    if (!discView || !connView) return;

    if (tokens && tokens.access_token) {
        discView.classList.add("hidden");
        connView.classList.remove("hidden");
    } else {
        discView.classList.remove("hidden");
        connView.classList.add("hidden");
    }
}

async function startInfiniteFlightOAuth() {
    try {
        const cfgRes = await fetch(`${API_URL}?action=auth_config`);
        const cfg = await cfgRes.json();
        if (!cfg.clientId) {
            showToast("IF_CLIENT_ID is missing on Vercel environment.");
            return;
        }

        const state = generateRandomString(24);
        const verifier = generateRandomString(64);
        const challenge = await generateCodeChallenge(verifier);
        const redirectUri = window.location.origin;

        sessionStorage.setItem("if_oauth_state", state);
        sessionStorage.setItem("if_oauth_verifier", verifier);
        sessionStorage.setItem("if_oauth_redirect", redirectUri);

        const scopes = [
            "openid",
            "profile",
            "offline_access",
            "live:organizations.read",
            "live:members.read",
            "live:aircraft.read",
            "live:schedules.read"
        ].join(" ");

        const params = new URLSearchParams({
            response_type: "code",
            client_id: cfg.clientId,
            redirect_uri: redirectUri,
            scope: scopes,
            state: state,
            code_challenge: challenge,
            code_challenge_method: "S256"
        });

        window.location.href = `${IF_AUTH_URL}?${params.toString()}`;
    } catch (e) {
        showToast("OAuth2 initialization failed.");
    }
}

async function handleOAuthCallbackIfPresent() {
    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get("code");
    const state = urlParams.get("state");
    if (!code) return;

    const savedState = sessionStorage.getItem("if_oauth_state");
    const verifier = sessionStorage.getItem("if_oauth_verifier");
    const redirectUri = sessionStorage.getItem("if_oauth_redirect") || window.location.origin;

    window.history.replaceState({}, document.title, window.location.pathname);

    if (!verifier || (savedState && state !== savedState)) {
        showToast("OAuth2 security state mismatch. Please try again.");
        return;
    }

    showToast("Completing Infinite Flight OAuth2 login...");
    try {
        const res = await fetch(`${API_URL}?action=oauth_token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                grant_type: "authorization_code",
                code,
                redirect_uri: redirectUri,
                code_verifier: verifier
            })
        });
        const data = await res.json();
        if (res.ok && data.access_token) {
            saveOAuthTokens(data);
            showToast("Infinite Flight OAuth2 Connected!");
            loadLiveOrganizations(true);
        } else {
            showToast(data.error_description || data.error || "OAuth2 token exchange failed.");
        }
    } catch (e) {
        showToast("OAuth2 network error.");
    }
}

async function getValidUserAccessToken() {
    const tokens = getOAuthTokens();
    if (!tokens || !tokens.access_token) return null;

    if (Date.now() < tokens.expires_at) {
        return tokens.access_token;
    }

    if (!tokens.refresh_token) {
        disconnectInfiniteFlightOAuth();
        return null;
    }

    try {
        const res = await fetch(`${API_URL}?action=oauth_token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                grant_type: "refresh_token",
                refresh_token: tokens.refresh_token
            })
        });
        const data = await res.json();
        if (res.ok && data.access_token) {
            saveOAuthTokens(data);
            return data.access_token;
        }
    } catch (e) {}
    return null;
}

// =========================================================
// LIVE ORGANIZATIONS
// =========================================================
async function loadLiveOrganizations(forceSync = false) {
    const area = document.getElementById("orgs-content-area");
    const token = await getValidUserAccessToken();
    if (!token) {
        if (area) {
            area.innerHTML = `<div class="empty-cell">Please sign in with Infinite Flight in <strong>My Profile</strong> to access your Live Organizations.</div>`;
        }
        return;
    }

    const cachedOrgs = getCache(CACHE_KEYS.ORGS, 90 * 1000, false);
    if (!forceSync && cachedOrgs && cachedOrgs.data) {
        renderLiveOrganizations(cachedOrgs.data);
        return;
    }

    if (forceSync && Date.now() - lastOrgFetchAt < ORG_CLIENT_COOLDOWN_MS) {
        const waitSec = Math.ceil((ORG_CLIENT_COOLDOWN_MS - (Date.now() - lastOrgFetchAt)) / 1000);
        showToast(`Rate-limit protection active (5/min). Wait ${waitSec}s.`);
        if (cachedOrgs && cachedOrgs.data) renderLiveOrganizations(cachedOrgs.data);
        return;
    }

    if (area) {
        area.innerHTML = `<div class="empty-cell">Syncing Live Organizations from Infinite Flight v3...</div>`;
    }

    try {
        lastOrgFetchAt = Date.now();
        const uKey = localStorage.getItem("if_username") || "oauth_pilot";
        const res = await fetch(`${API_URL}?action=organizations&userKey=${encodeURIComponent(uKey)}&force=${forceSync ? "1" : "0"}`, {
            headers: { "Authorization": `Bearer ${token}` }
        });
        const data = await res.json();

        if (!res.ok) {
            if (area) area.innerHTML = `<div class="empty-cell" style="color:#FF4D6D;">${data.error || "Unable to load organizations."}</div>`;
            return;
        }

        const orgs = Array.isArray(data.organizations) ? data.organizations : [];
        setCache(CACHE_KEYS.ORGS, orgs);
        renderLiveOrganizations(orgs);
        if (forceSync) showToast("Live Organizations synced!");
    } catch (e) {
        if (area) area.innerHTML = `<div class="empty-cell" style="color:#FF4D6D;">Network error while syncing Live Organizations.</div>`;
    }
}

function switchOrgSubTab(orgId, subTab, btnEl) {
    const card = document.getElementById(`org-card-${orgId}`);
    if (!card) return;
    card.querySelectorAll(".org-sub-btn").forEach(b => b.classList.remove("active"));
    card.querySelectorAll(".org-sub-view").forEach(v => v.classList.add("hidden"));
    if (btnEl) btnEl.classList.add("active");
    const target = document.getElementById(`org-view-${orgId}-${subTab}`);
    if (target) target.classList.remove("hidden");
}

function dispatchOrgScheduleToSimbrief(callsign, modelName) {
    const acIcao = mapAircraftToSimbriefCode(modelName);
    const sbId = localStorage.getItem("if_simbrief_id") || "";
    const params = new URLSearchParams({
        type: acIcao,
        fltnum: (callsign || "").replace(/[^0-9]/g, "") || "101",
        airline: (callsign || "").replace(/[^A-Z]/gi, "").slice(0, 3) || "ORB"
    });
    if (sbId) params.set("userid", sbId);
    window.open(`https://dispatch.simbrief.com/options/custom?${params.toString()}`, "_blank", "noopener,noreferrer");
}

function renderLiveOrganizations(orgs) {
    const area = document.getElementById("orgs-content-area");
    if (!area) return;

    if (!orgs || orgs.length === 0) {
        area.innerHTML = `<div class="empty-cell">No active Live Organizations found for your Infinite Flight account.</div>`;
        return;
    }

    const roleNames = { 0: "Member", 1: "Admin", 2: "Owner" };

    area.innerHTML = orgs.map(org => {
        const aircraftList = Array.isArray(org.aircraft) ? org.aircraft : [];
        const membersList = Array.isArray(org.members) ? org.members : [];
        const schedulesList = Array.isArray(org.schedules) ? org.schedules : [];

        const acHtml = aircraftList.length > 0 ? `<div class="fleet-grid">${aircraftList.map(ac => {
            const isHangared = ac.isFleetActiveSlot === false || ac.visibility === 0;
            const liveMatch = flightsData.find(f =>
                (f.callsign || "").toUpperCase() === (ac.registration || "").toUpperCase()
            );

            let statusBadge = isHangared
                ? `<span class="fleet-status-hangar">HANGARED / STORAGE</span>`
                : `<span class="fleet-status-active">ACTIVE FLEET</span>`;

            if (liveMatch) {
                statusBadge = `<span class="fleet-status-airborne">AIRBORNE • ${Math.round(liveMatch.altitude || 0)} ft</span>`;
            }

            return `
                <div class="fleet-item">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                        <strong style="color:var(--neon-cyan); font-size:14px;">${ac.registration || "NO-REG"}</strong>
                        ${statusBadge}
                    </div>
                    <div style="font-size:12px; color:#e2e8f0;">${ac.modelName || "Aircraft"}</div>
                    <div style="font-size:10px; color:var(--text-muted); margin-top:4px;">Fleet Rank #${ac.fleetRank || "-"} • Priority ${ac.fleetPriority || 0}</div>
                </div>
            `;
        }).join("")}</div>` : `<div class="empty-cell">No aircraft registered in this organization.</div>`;

        const schedHtml = schedulesList.length > 0 ? schedulesList.map(sch => {
            const assignedAc = aircraftList.find(a => a.id === sch.aircraftId);
            const regText = assignedAc ? `${assignedAc.registration} (${assignedAc.modelName})` : "Assigned Fleet Aircraft";
            const modelForSb = assignedAc ? assignedAc.modelName : "B77W";
            return `
                <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:10px; padding:12px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
                    <div>
                        <strong style="color:var(--neon-cyan); font-size:14px;">${sch.callsign || "SCHEDULED"}</strong>
                        <span style="font-size:11px; color:var(--text-muted); margin-left:8px;">Seq #${sch.sequence || 1}</span>
                        <div style="font-size:12px; color:#cbd5e1; margin-top:3px;">${regText}</div>
                    </div>
                    <button class="icon-btn" style="font-size:11px; padding:6px 12px;" onclick="dispatchOrgScheduleToSimbrief('${sch.callsign || ""}', '${modelForSb}')">Dispatch SimBrief</button>
                </div>
            `;
        }).join("") : `<div class="empty-cell">No open schedules currently active.</div>`;

        const memHtml = membersList.length > 0 ? membersList.map(m => `
            <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; border-bottom:1px solid rgba(255,255,255,0.06);">
                <div>
                    <strong style="color:#ffffff;">${m.username || "Pilot"}</strong>
                    <span style="font-size:11px; color:var(--neon-pink); margin-left:8px;">${roleNames[m.role] || "Member"}</span>
                </div>
                <span style="font-size:11px; color:var(--neon-cyan); font-weight:bold;">${m.activeLifts || 0} Active Lifts</span>
            </div>
        `).join("") : `<div class="empty-cell">Member list unavailable.</div>`;

        return `
            <div id="org-card-${org.id}" class="org-card">
                <div class="org-card-top">
                    <div>
                        <h4 style="margin:0; font-size:18px; color:var(--neon-cyan);">${org.name}</h4>
                        <p style="margin:4px 0 0 0; font-size:12px; color:var(--text-muted);">${org.description || "Active Infinite Flight Organization"}</p>
                    </div>
                    <span class="org-role-badge">Your Role: ${roleNames[org.role] || "Member"}</span>
                </div>

                <div class="org-sub-tabs">
                    <button class="org-sub-btn active" onclick="switchOrgSubTab('${org.id}', 'fleet', this)">Fleet &amp; Hangar (${aircraftList.length})</button>
                    <button class="org-sub-btn" onclick="switchOrgSubTab('${org.id}', 'schedules', this)">Open Schedules (${schedulesList.length})</button>
                    <button class="org-sub-btn" onclick="switchOrgSubTab('${org.id}', 'members', this)">Members &amp; Lifts (${membersList.length})</button>
                </div>

                <div id="org-view-${org.id}-fleet" class="org-sub-view">${acHtml}</div>
                <div id="org-view-${org.id}-schedules" class="org-sub-view hidden">${schedHtml}</div>
                <div id="org-view-${org.id}-members" class="org-sub-view hidden">${memHtml}</div>
            </div>
        `;
    }).join("");
}

// =========================================================
// CACHE TIMER & MAIN FLIGHT FETCH (20s TELEMETRY)
// =========================================================
function updateCacheTimerUI() {
    const timerEl = document.getElementById("cache-timer");
    const refreshBtn = document.getElementById("btn-smart-refresh");
    const cached = getCache(CACHE_KEYS.MAIN, CACHE_TTL_MS, false);

    if (!cached) {
        if (timerEl) timerEl.innerText = "• Sync Ready";
        if (refreshBtn) {
            refreshBtn.classList.remove("refresh-locked");
            refreshBtn.classList.add("refresh-ready");
        }
        return;
    }

    const remainingSec = Math.max(0, Math.ceil((CACHE_TTL_MS - (Date.now() - cached.timestamp)) / 1000));
    if (timerEl) timerEl.innerText = `• Live ${remainingSec}s`;

    if (refreshBtn) {
        if (remainingSec === 0) {
            refreshBtn.classList.remove("refresh-locked");
            refreshBtn.classList.add("refresh-ready");
        } else {
            refreshBtn.classList.add("refresh-locked");
            refreshBtn.classList.remove("refresh-ready");
        }
    }
}

setInterval(updateCacheTimerUI, 1000);

function smartRefreshData() {
    const cached = getCache(CACHE_KEYS.MAIN, CACHE_TTL_MS, false);
    if (cached && cached.data) {
        const remainingSec = Math.ceil((CACHE_TTL_MS - (Date.now() - cached.timestamp)) / 1000);
        applyFlightPayload(cached.data);
        showToast(`Telemetry fresh — next sync in ${remainingSec}s`);
        return;
    }
    showToast("Syncing live flight data...");
    fetchFlightData(true);
}

async function fetchFlightData(forceRefresh = false) {
    if (isFetchingFlights) return;

    const cached = getCache(CACHE_KEYS.MAIN, CACHE_TTL_MS, true);
    if (!forceRefresh && cached && !cached.isExpired && cached.data) {
        applyFlightPayload(cached.data);
        updateCacheTimerUI();
        return;
    }

    if (flightsData.length === 0 && cached && cached.data) {
        applyFlightPayload(cached.data);
    }

    isFetchingFlights = true;
    try {
        const res = await fetch(API_URL);
        if (!res.ok) return;
        const data = await res.json();

        const hasValidFlights = Array.isArray(data.result) && data.result.length > 0;
        const hasValidAtc = Array.isArray(data.atc) && data.atc.length > 0;

        if (hasValidFlights || hasValidAtc) {
            setCache(CACHE_KEYS.MAIN, data);
            applyFlightPayload(data);
        }
        updateCacheTimerUI();
    } catch (e) {
        console.error("Fetch Error:", e);
    } finally {
        isFetchingFlights = false;
    }
}

function applyFlightPayload(data) {
    if (Array.isArray(data.result) && data.result.length > 0) {
        flightsData = data.result;
    }
    if (Array.isArray(data.atc) && data.atc.length > 0) {
        atcData = data.atc;
    }

    const routeCache = getCache(CACHE_KEYS.ROUTES, ROUTE_TTL_MS, false);
    const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};

    flightsData.forEach(f => {
        if (savedRoutes[f.flightId]) {
            f.originAirport = savedRoutes[f.flightId].origin;
            f.destinationAirport = savedRoutes[f.flightId].dest;
            f.waypoints = savedRoutes[f.flightId].waypoints || [];
            if (savedRoutes[f.flightId].destCoords) {
                f.destCoords = savedRoutes[f.flightId].destCoords;
            }
            f._planFetched = true;
        }
    });

    const countEl = document.getElementById("live-flight-count");
    if (countEl) countEl.innerText = `${flightsData.length} Flights`;

    updateAtcBadges();
    updateTrendingWidget();
    renderActiveTab();

    if (flightsData.length > 0) {
        checkAutoPirep(flightsData);
    }
}

async function fetchSingleFlightPlan(flight) {
    if (!flight || !flight.sessionId || !flight.flightId) return;
    try {
        const res = await fetch(`${API_URL}?action=flightplan&sessionId=${encodeURIComponent(flight.sessionId)}&flightId=${encodeURIComponent(flight.flightId)}`);
        if (!res.ok) return;
        const updates = await res.json();
        if (Array.isArray(updates) && updates.length > 0) {
            const u = updates[0];
            if (u.origin && u.origin !== "N/A") flight.originAirport = u.origin;
            if (u.dest && u.dest !== "N/A") flight.destinationAirport = u.dest;
            flight.waypoints = Array.isArray(u.waypoints) ? u.waypoints : [];
            flight.destCoords = u.destCoords || null;
            flight._planFetched = true;

            if (!flight.destCoords && flight.waypoints.length > 0) {
                const lastWp = flight.waypoints[flight.waypoints.length - 1];
                if (lastWp && lastWp.latitude != null && lastWp.longitude != null) {
                    flight.destCoords = [parseFloat(lastWp.latitude), parseFloat(lastWp.longitude)];
                }
            }

            const routeCache = getCache(CACHE_KEYS.ROUTES, ROUTE_TTL_MS, false);
            const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};
            savedRoutes[flight.flightId] = {
                origin: flight.originAirport || "N/A",
                dest: flight.destinationAirport || "N/A",
                waypoints: flight.waypoints,
                destCoords: flight.destCoords || null
            };
            setCache(CACHE_KEYS.ROUTES, savedRoutes);
            updateTrendingWidget();

            if (currentSelectedFlight && currentSelectedFlight.flightId === flight.flightId) {
                updatePilotCardRouteUI(flight);
            }
        }
    } catch (e) {
        console.error("Single flight plan error:", e);
    }
}

updateOAuthUI();
handleOAuthCallbackIfPresent();
fetchFlightData(false);
setInterval(() => {
    if (!getCache(CACHE_KEYS.MAIN, CACHE_TTL_MS, false)) {
        fetchFlightData(true);
    }
}, 5000);

function updateAtcBadges() {
    const exp = atcData.filter(a => (a.serverName || "").toLowerCase().includes("expert")).length;
    const trn = atcData.filter(a => (a.serverName || "").toLowerCase().includes("training")).length;
    document.getElementById("badge-expert").innerText = `${exp} ATC`;
    document.getElementById("badge-training").innerText = `${trn} ATC`;
}

function toggleMobileTrends() {
    if (window.innerWidth >= 900) return;
    const body = document.getElementById("trends-body");
    const arrow = document.getElementById("mobile-trends-arrow");
    if (!body) return;
    const isOpen = body.classList.toggle("mobile-open");
    if (arrow) arrow.innerHTML = isOpen ? "&#9652;" : "&#9662;";
}

function switchTab(tabId, btnEl) {
    activeTab = tabId;
    visibleFlightLimit = 100;
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");

    const sidebar = document.getElementById("trends-sidebar");
    if (sidebar) {
        if (["atc", "leaderboard", "planner", "orgs"].includes(tabId)) {
            sidebar.classList.add("mobile-hidden-tab");
        } else {
            sidebar.classList.remove("mobile-hidden-tab");
        }
    }

    if (tabId === "atc") document.getElementById("tab-atc").classList.add("active");
    else if (tabId === "leaderboard") document.getElementById("tab-leaderboard").classList.add("active");
    else if (tabId === "orgs") {
        document.getElementById("tab-orgs").classList.add("active");
        loadLiveOrganizations(false);
    } else if (tabId === "planner") document.getElementById("tab-planner").classList.add("active");
    else document.getElementById("tab-flights").classList.add("active");

    if (tabId !== "planner" && tabId !== "orgs") renderActiveTab();
}

function updateTrendingWidget() {
    const srvFilter = document.getElementById("trendServer").value;
    const acCounts = {};
    const airportTraffic = {};

    flightsData.forEach(f => {
        if (srvFilter !== "ALL" && !(f.serverName || "").toLowerCase().includes(srvFilter)) return;

        if (f.aircraftName && f.aircraftName !== "Unknown Aircraft") {
            acCounts[f.aircraftName] = (acCounts[f.aircraftName] || 0) + 1;
        }

        const orig = (f.originAirport || "").trim().toUpperCase();
        if (orig && orig !== "N/A" && orig !== "LOADING" && orig !== "UNKNOWN" && orig.length === 4) {
            if (!airportTraffic[orig]) airportTraffic[orig] = { dep: 0, arr: 0 };
            airportTraffic[orig].dep++;
        }

        const dest = (f.destinationAirport || "").trim().toUpperCase();
        if (dest && dest !== "N/A" && dest !== "LOADING" && dest !== "UNKNOWN" && dest.length === 4) {
            if (!airportTraffic[dest]) airportTraffic[dest] = { dep: 0, arr: 0 };
            airportTraffic[dest].arr++;
        }
    });

    const topAc = Object.entries(acCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);

    const topAirports = Object.entries(airportTraffic)
        .map(([icao, stats]) => ({ icao, dep: stats.dep, arr: stats.arr, total: stats.dep + stats.arr }))
        .filter(a => a.total > 0)
        .sort((a, b) => b.total - a.total)
        .slice(0, 5);

    const acEl = document.getElementById("trend-aircraft");
    acEl.innerHTML = topAc.length > 0
        ? topAc.map(item => `<li><span>${item[0]}</span><span class="val">${item[1]}</span></li>`).join("")
        : `<li><span class="muted">No active aircraft</span></li>`;

    const aptEl = document.getElementById("trend-airports");
    const mobileSummary = document.getElementById("mobile-trends-summary");

    if (topAirports.length > 0) {
        aptEl.innerHTML = topAirports.map(a => `
            <li>
                <strong>${a.icao}</strong>
                <span class="apt-stats">
                    <span class="dep-tag">${a.dep} DEP</span>
                    <span class="arr-tag">${a.arr} ARR</span>
                </span>
            </li>
        `).join("");
        if (mobileSummary) {
            mobileSummary.innerText = `Top: ${topAirports[0].icao} (${topAirports[0].dep} DEP / ${topAirports[0].arr} ARR)`;
        }
    } else {
        aptEl.innerHTML = `<li><span class="muted">No terminal traffic detected</span></li>`;
        if (mobileSummary) mobileSummary.innerText = "Tap to view";
    }
}

function setSort(col) {
    if (sortCol === col) sortAsc = !sortAsc;
    else { sortCol = col; sortAsc = true; }

    document.querySelectorAll(".sort-ind").forEach(el => el.innerText = "⇅");
    const activeInd = document.getElementById(`sort-${col}`);
    if (activeInd) activeInd.innerText = sortAsc ? "▲" : "▼";

    renderActiveTab();
}

function handleSearch() {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
        visibleFlightLimit = 100;
        renderActiveTab();
    }, 250);
}

function loadMoreFlights() {
    visibleFlightLimit += 150;
    renderActiveTab();
}

function renderActiveTab() {
    const searchTerm = document.getElementById("globalSearch").value.toLowerCase();
    if (activeTab === "leaderboard") renderLeaderboard(searchTerm);
    else if (activeTab === "atc") renderAtcTables(searchTerm);
    else renderFlightsTable(activeTab, searchTerm);
}

function renderFlightsTable(serverFilter, searchTerm) {
    let filtered = flightsData.filter(f =>
        (f.serverName || "").toLowerCase().includes(serverFilter) && matchesFlightChips(f)
    );
    if (searchTerm) {
        filtered = filtered.filter(f =>
            (f.callsign || "").toLowerCase().includes(searchTerm) ||
            (f.username || "").toLowerCase().includes(searchTerm) ||
            (f.liveryName || "").toLowerCase().includes(searchTerm) ||
            (f.aircraftName || "").toLowerCase().includes(searchTerm) ||
            (f.virtualOrganization || "").toLowerCase().includes(searchTerm)
        );
    }

    filtered.sort((a, b) => {
        if (sortCol === "speed" || sortCol === "altitude") {
            const numA = Number(a[sortCol] || 0);
            const numB = Number(b[sortCol] || 0);
            return sortAsc ? numA - numB : numB - numA;
        }
        const valA = (a[sortCol] || "").toString().toLowerCase();
        const valB = (b[sortCol] || "").toString().toLowerCase();
        if (valA < valB) return sortAsc ? -1 : 1;
        if (valA > valB) return sortAsc ? 1 : -1;
        return 0;
    });

    const tbody = document.getElementById("flights-tbody");
    if (!tbody) return;
    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">No flights match current filters.</td></tr>`;
        return;
    }

    const slice = filtered.slice(0, visibleFlightLimit);
    const fragment = document.createDocumentFragment();
    slice.forEach(f => {
        const vs = Number(f.verticalSpeed || 0);
        const vsIndicator = vs > 300 ? `<span style="color:#00ff88; font-size:10px; margin-left:4px;">&#9650;</span>`
                          : vs < -150 ? `<span style="color:var(--neon-pink); font-size:10px; margin-left:4px;">&#9660;</span>`
                          : "";

        const tr = document.createElement("tr");
        tr.onclick = () => openPilotCard(f);
        tr.innerHTML = `
            <td style="font-weight:bold; color:var(--neon-cyan);">${f.callsign || "-"}</td>
            <td>${f.username || "Unknown"}</td>
            <td>${f.aircraftName || "-"}</td>
            <td>${f.liveryName || "-"}</td>
            <td><span style="background:rgba(255,255,255,0.08); padding:3px 8px; border-radius:12px; font-size:11px;">${f.virtualOrganization || "-"}</span></td>
            <td>${Math.round(f.speed || 0)} kts</td>
            <td>${Math.round(f.altitude || 0)} ft${vsIndicator}</td>
        `;
        fragment.appendChild(tr);
    });

    if (filtered.length > visibleFlightLimit) {
        const moreTr = document.createElement("tr");
        moreTr.innerHTML = `<td colspan="7" style="text-align:center; padding:14px;"><button class="icon-btn" onclick="loadMoreFlights()">Show More (${slice.length} / ${filtered.length})</button></td>`;
        fragment.appendChild(moreTr);
    }

    tbody.innerHTML = "";
    tbody.appendChild(fragment);
}

// =========================================================
// LIVE TOWER OPS (GO-AROUND, ARRIVALS, DISRUPTIONS)
// =========================================================
const TELEMETRY_HISTORY_KEY = "orbitlive_telemetry_hist_v1";

function recordFlightTelemetrySnapshot(flights) {
    try {
        const prevRaw = sessionStorage.getItem(TELEMETRY_HISTORY_KEY);
        const prevMap = prevRaw ? JSON.parse(prevRaw) : {};
        const nextMap = {};

        flights.forEach(f => {
            if (!f.flightId) return;
            const prev = prevMap[f.flightId];
            nextMap[f.flightId] = {
                alt: Number(f.altitude || 0),
                vs: Number(f.verticalSpeed || 0),
                spd: Number(f.speed || 0),
                prevAlt: prev ? prev.alt : Number(f.altitude || 0),
                prevVs: prev ? prev.vs : Number(f.verticalSpeed || 0),
                ts: Date.now()
            };
        });
        sessionStorage.setItem(TELEMETRY_HISTORY_KEY, JSON.stringify(nextMap));
        return nextMap;
    } catch (e) {
        return {};
    }
}

function getAirportCenterCoords(icao, srv) {
    const clean = (icao || "").toUpperCase();
    if (AIRPORT_COORDS[clean]) return AIRPORT_COORDS[clean];
    const atcWithCoords = atcData.find(a =>
        (a.airportName || "").toUpperCase() === clean &&
        (a.serverName || "").toLowerCase().includes(srv) &&
        a.latitude != null && a.longitude != null
    );
    if (atcWithCoords) return [Number(atcWithCoords.latitude), Number(atcWithCoords.longitude)];
    return null;
}

function getLastWaypointIcao(f) {
    if (Array.isArray(f.waypoints) && f.waypoints.length > 0) {
        const lastWp = f.waypoints[f.waypoints.length - 1];
        const ident = typeof lastWp === "string" ? lastWp : (lastWp.name || lastWp.ident || "");
        if (ident && ident.trim().length === 4) return ident.trim().toUpperCase();
    }
    return (f.destinationAirport || "").trim().toUpperCase();
}

function getFirstWaypointIcao(f) {
    if (Array.isArray(f.waypoints) && f.waypoints.length > 0) {
        const firstWp = f.waypoints[0];
        const ident = typeof firstWp === "string" ? firstWp : (firstWp.name || firstWp.ident || "");
        if (ident && ident.trim().length === 4) return ident.trim().toUpperCase();
    }
    return (f.originAirport || "").trim().toUpperCase();
}

function analyzeAirportOperations(icao, srv) {
    const targetIcao = (icao || "").trim().toUpperCase();
    const aptCoords = getAirportCenterCoords(targetIcao, srv);
    const histMap = recordFlightTelemetrySnapshot(flightsData);

    const srvFlights = flightsData.filter(f => (f.serverName || "").toLowerCase().includes(srv));

    const goArounds = [];
    const arrivals = [];
    const departures = [];
    const disruptions = [];
    let groundQueueCount = 0;

    srvFlights.forEach(f => {
        const fLat = Number(f.latitude);
        const fLon = Number(f.longitude);
        const alt = Number(f.altitude || 0);
        const spd = Number(f.speed || 0);
        const vs = Number(f.verticalSpeed || 0);

        const lastWp = getLastWaypointIcao(f);
        const firstWp = getFirstWaypointIcao(f);

        let distNm = null;
        if (aptCoords && !isNaN(fLat) && !isNaN(fLon)) {
            distNm = calculateDistanceNM(fLat, fLon, aptCoords[0], aptCoords[1]);
        }

        const isDestMatch = lastWp === targetIcao;
        const isOrigMatch = firstWp === targetIcao;
        const isNearAirport = distNm !== null && distNm <= 45;

        if (!isDestMatch && !isOrigMatch && !isNearAirport) return;

        const hist = histMap[f.flightId];
        const climbedAfterLow = hist && hist.prevAlt > 150 && hist.prevAlt < 4200 && (alt - hist.prevAlt) >= 350 && vs > 450;
        const suddenClimbNearFinal = distNm !== null && distNm <= 14 && alt > 400 && alt < 4500 && vs > 650 && !isOrigMatch;

        if ((isDestMatch || (distNm !== null && distNm <= 16)) && (climbedAfterLow || suddenClimbNearFinal)) {
            goArounds.push({
                flight: f,
                distNm,
                reason: `Climbing +${Math.round(vs)} fpm at ${Math.round(alt)} ft`
            });
            return;
        }

        if (distNm !== null && distNm <= 3.5 && alt < 600 && spd < 38) {
            groundQueueCount++;
            return;
        }

        if (isOrigMatch && alt >= 400 && alt < 18000 && vs > 350) {
            departures.push({ flight: f, distNm });
            return;
        }

        if (isDestMatch || (distNm !== null && distNm <= 35 && vs < -200 && alt < 16000)) {
            if (distNm !== null && distNm <= 10 && alt < 4000 && spd > 215) {
                disruptions.push({
                    flight: f,
                    tag: "HIGH SPEED FINAL",
                    detail: `${Math.round(spd)} kts @ ${distNm} NM`
                });
            } else if (distNm !== null && distNm >= 8 && distNm <= 28 && alt >= 4500 && alt <= 12000 && Math.abs(vs) < 180 && spd >= 170 && spd <= 245) {
                disruptions.push({
                    flight: f,
                    tag: "HOLDING / ORBIT",
                    detail: `${Math.round(alt)} ft • ${distNm} NM`
                });
            }

            arrivals.push({ flight: f, distNm, isExactWaypoint: isDestMatch });
        }
    });

    if (groundQueueCount >= 3) {
        disruptions.push({
            flight: null,
            tag: "TAXI / RUNWAY DELAY",
            detail: `${groundQueueCount} aircraft waiting on ground`
        });
    }

    arrivals.sort((a, b) => (a.distNm ?? 999) - (b.distNm ?? 999));
    departures.sort((a, b) => (a.distNm ?? 999) - (b.distNm ?? 999));

    return { goArounds, arrivals, departures, disruptions };
}

function openFlightById(flightId) {
    const found = flightsData.find(f => f.flightId === flightId);
    if (found) openPilotCard(found);
}

function renderAirportOpsHTML(icao, srv, uniqueKey) {
    const ops = analyzeAirportOperations(icao, srv);

    const goAroundHtml = ops.goArounds.length > 0
        ? ops.goArounds.map(g => `
            <div class="ops-alert-row go-around" onclick="openFlightById('${g.flight.flightId}')">
                <div>
                    <span class="ops-badge-danger">GO-AROUND</span>
                    <strong style="color:#fff; margin-left:6px;">${g.flight.callsign}</strong>
                    <span style="font-size:10px; color:#e2e8f0;">(${g.flight.aircraftName || ""})</span>
                </div>
                <span style="font-size:10px; color:#ffb3c6;">${g.reason}</span>
            </div>
        `).join("")
        : `<div class="ops-empty-line">No missed approaches reported</div>`;

    const disruptionHtml = ops.disruptions.length > 0
        ? ops.disruptions.map(d => `
            <div class="ops-alert-row disruption" ${d.flight ? `onclick="openFlightById('${d.flight.flightId}')"` : ""}>
                <div>
                    <span class="ops-badge-warn">${d.tag}</span>
                    ${d.flight ? `<strong style="color:#fff; margin-left:6px;">${d.flight.callsign}</strong>` : ""}
                </div>
                <span style="font-size:10px; color:#ffd166;">${d.detail}</span>
            </div>
        `).join("")
        : `<div class="ops-empty-line">Normal traffic flow • No delays</div>`;

    const arrHtml = ops.arrivals.length > 0
        ? ops.arrivals.slice(0, 8).map(a => {
            const etaMin = a.distNm != null && (a.flight.speed || 0) > 80
                ? `~${Math.max(1, Math.round((a.distNm / a.flight.speed) * 60))}m`
                : "";
            return `
                <div class="ops-traffic-row" onclick="openFlightById('${a.flight.flightId}')">
                    <div>
                        <strong style="color:var(--neon-cyan);">${a.flight.callsign}</strong>
                        <span style="font-size:10px; color:var(--text-muted); margin-left:5px;">${a.flight.aircraftName || ""}</span>
                        ${a.isExactWaypoint ? `<span class="ops-wpt-tag">WPT:${icao}</span>` : ""}
                    </div>
                    <div style="font-size:11px; color:#00ff88;">
                        ${a.distNm != null ? `${a.distNm} NM` : `${Math.round(a.flight.altitude || 0)} ft`} ${etaMin}
                    </div>
                </div>
            `;
        }).join("")
        : `<div class="ops-empty-line">No inbound arrivals detected</div>`;

    const depHtml = ops.departures.length > 0
        ? ops.departures.slice(0, 6).map(d => `
            <div class="ops-traffic-row" onclick="openFlightById('${d.flight.flightId}')">
                <div>
                    <strong style="color:#ffffff;">${d.flight.callsign}</strong>
                    <span style="font-size:10px; color:var(--text-muted); margin-left:5px;">${d.flight.aircraftName || ""}</span>
                </div>
                <div style="font-size:11px; color:var(--neon-cyan);">
                    ${Math.round(d.flight.altitude || 0)} ft &uarr;
                </div>
            </div>
        `).join("")
        : `<div class="ops-empty-line">No recent departures</div>`;

    return `
        <div class="airport-ops-box">
            <div class="ops-header-bar">
                <span>LIVE TOWER OPS — ${icao}</span>
                <span class="ops-live-pill">ARR ${ops.arrivals.length} • DEP ${ops.departures.length}</span>
            </div>

            <div class="ops-section">
                <div class="ops-sec-title">MISSED APPROACHES (GO-AROUNDS)</div>
                ${goAroundHtml}
            </div>

            <div class="ops-section">
                <div class="ops-sec-title">DISRUPTIONS &amp; ADVISORIES</div>
                ${disruptionHtml}
            </div>

            <div class="ops-split-grid">
                <div class="ops-section">
                    <div class="ops-sec-title">INBOUND ARRIVALS</div>
                    ${arrHtml}
                </div>
                <div class="ops-section">
                    <div class="ops-sec-title">DEPARTURES</div>
                    ${depHtml}
                </div>
            </div>
        </div>
    `;
}

async function hydrateNearbyFlightPlansForAirport(icao, srv, uniqueKey) {
    const aptCoords = getAirportCenterCoords(icao, srv);
    if (!aptCoords) return;

    const candidates = flightsData.filter(f => {
        if (!(f.serverName || "").toLowerCase().includes(srv)) return false;
        if (f._planFetched) return false;
        const d = calculateDistanceNM(Number(f.latitude), Number(f.longitude), aptCoords[0], aptCoords[1]);
        return !isNaN(d) && d <= 55;
    }).slice(0, 10);

    if (candidates.length === 0) return;

    try {
        const body = candidates.map(c => ({ sessionId: c.sessionId, flightId: c.flightId }));
        const res = await fetch(`${API_URL}?action=batch_routes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        if (!res.ok) return;
        const updates = await res.json();
        if (!Array.isArray(updates)) return;

        const routeCache = getCache(CACHE_KEYS.ROUTES, ROUTE_TTL_MS, false);
        const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};

        updates.forEach(u => {
            const target = flightsData.find(fl => fl.flightId === u.flightId);
            if (target) {
                if (u.origin && u.origin !== "N/A") target.originAirport = u.origin;
                if (u.dest && u.dest !== "N/A") target.destinationAirport = u.dest;
                target.waypoints = Array.isArray(u.waypoints) ? u.waypoints : [];
                target.destCoords = u.destCoords || null;
                target._planFetched = true;

                savedRoutes[target.flightId] = {
                    origin: target.originAirport || "N/A",
                    dest: target.destinationAirport || "N/A",
                    waypoints: target.waypoints,
                    destCoords: target.destCoords
                };
            }
        });

        setCache(CACHE_KEYS.ROUTES, savedRoutes);
        const opsContainer = document.getElementById(`ops-${uniqueKey}`);
        if (opsContainer) {
            opsContainer.innerHTML = renderAirportOpsHTML(icao, srv, uniqueKey);
        }
    } catch (e) {}
}

function renderAtcTables(searchTerm) {
    const typesMap = { 0: "GND", 1: "TWR", 2: "UNICOM", 3: "CLR", 4: "APP", 5: "DEP", 6: "CTR", 7: "ATIS" };
    const typeOrder = [7, 3, 0, 1, 5, 4];

    const buildHtml = (srv) => {
        let atcs = atcData.filter(a =>
            (a.serverName || "").toLowerCase().includes(srv) &&
            ((a.airportName || "").toLowerCase().includes(searchTerm) || (a.username || "").toLowerCase().includes(searchTerm))
        );

        if (atcs.length === 0) return `<div style="text-align:center; padding:20px; color:var(--text-muted);">No ATC online</div>`;

        let airports = {};
        let centers = [];
        atcs.forEach(a => {
            if (a.type === 6) centers.push(a);
            else {
                let apt = a.airportName || "Unknown";
                if (!airports[apt]) airports[apt] = [];
                airports[apt].push(a);
            }
        });

        let html = "";

        if (centers.length > 0) {
            html += `<div class="atc-group-title">En-Route Centers (FIR)</div>`;
            centers.sort((a, b) => (a.airportName || "").localeCompare(b.airportName || "")).forEach(c => {
                html += `<div class="atc-item"><span style="font-weight:bold; font-size:14px;">${c.airportName || "CENTER"}</span><div style="display:flex; gap:10px; align-items:center;"><span class="atc-type t-6">CTR</span><span class="atc-user">${c.username}</span></div></div>`;
            });
        }

        const aptKeys = Object.keys(airports).sort();
        if (aptKeys.length > 0) {
            html += `<div class="atc-group-title" style="margin-top:16px;">Local Airports (Tap for Tower Ops &amp; Go-Arounds)</div>`;
            aptKeys.forEach(apt => {
                const sId = airports[apt][0].sessionId;
                const uniqueKey = `${srv}-${apt.replace(/[^a-zA-Z0-9]/g, "")}`;
                const isOpen = openAtcAccordions.has(uniqueKey);
                const opsPreview = analyzeAirportOperations(apt, srv);
                const alertPill = opsPreview.goArounds.length > 0
                    ? `<span class="ops-badge-danger" style="margin-left:6px;">${opsPreview.goArounds.length} GO-AROUND</span>`
                    : (opsPreview.arrivals.length > 0 ? `<span class="ops-wpt-tag">${opsPreview.arrivals.length} ARR</span>` : "");

                html += `
                    <div class="atc-airport-card">
                        <div class="atc-airport-header" onclick="toggleAtcAccordion('${uniqueKey}', '${apt}', '${srv}')">
                            <span>${apt} ${alertPill} ${isOpen ? "&#9652;" : "&#9662;"}</span> 
                            <span style="font-size:11px; color:var(--text-muted); font-weight:normal;">${airports[apt].length} Freq</span>
                        </div>
                        <div id="acc-${uniqueKey}" class="atc-facilities" style="display:${isOpen ? "flex" : "none"};">
                            <div id="ops-${uniqueKey}">${renderAirportOpsHTML(apt, srv, uniqueKey)}</div>
                            <div style="margin:8px 0;">
                                <button id="btn-atis-${uniqueKey}" class="glass-submit-btn" style="padding:7px 12px; font-size:11px; width:100%;" onclick="loadAtisMetar('${sId}', '${apt}', '${uniqueKey}')">Fetch ATIS &amp; Real METAR</button>
                                <div id="info-${uniqueKey}" style="margin-top:8px; font-size:11px; color:#e2e8f0; background:rgba(0,0,0,0.55); padding:10px; border-radius:6px; display:none; line-height:1.5;"></div>
                            </div>
                `;

                airports[apt].sort((a, b) => typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type)).forEach(f => {
                    html += `<div class="atc-fac-row"><span class="atc-type t-${f.type}">${typesMap[f.type] || "ATC"}</span><span class="atc-user">${f.username}</span></div>`;
                });
                html += `</div></div>`;
            });
        }
        return html;
    };

    const expContainer = document.getElementById("atc-expert-list");
    if (expContainer) expContainer.innerHTML = buildHtml("expert");
    const trnContainer = document.getElementById("atc-training-list");
    if (trnContainer) trnContainer.innerHTML = buildHtml("training");
}

function toggleAtcAccordion(uniqueKey, icao, srv) {
    const el = document.getElementById(`acc-${uniqueKey}`);
    if (!el) return;
    const isCurrentlyOpen = openAtcAccordions.has(uniqueKey);

    if (isCurrentlyOpen) {
        openAtcAccordions.delete(uniqueKey);
        el.style.display = "none";
    } else {
        openAtcAccordions.add(uniqueKey);
        el.style.display = "flex";
        if (icao && srv) {
            hydrateNearbyFlightPlansForAirport(icao, srv, uniqueKey);
        }
    }
}

async function fetchRealMetar(icao) {
    const cleanIcao = (icao || "").trim().toUpperCase();
    if (cleanIcao.length !== 4) return "Invalid ICAO code.";

    try {
        const res1 = await fetch(`https://metar.vatsim.net/${cleanIcao}`);
        if (res1.ok) {
            const txt = await res1.text();
            if (txt && txt.trim().length > 6 && !txt.includes("No METAR")) return txt.trim();
        }
    } catch (e) {}

    try {
        const res3 = await fetch(`${API_URL}?action=metar&icao=${cleanIcao}`);
        if (res3.ok) {
            const data = await res3.json();
            if (data && (data.metar || data.result)) return data.metar || data.result;
        }
    } catch (e) {}

    return "METAR data currently unavailable.";
}

async function loadAtisMetar(sessionId, icao, uniqueKey) {
    const btn = document.getElementById(`btn-atis-${uniqueKey}`);
    const infoBox = document.getElementById(`info-${uniqueKey}`);
    if (!btn || !infoBox) return;

    btn.innerText = "Fetching Data...";
    infoBox.style.display = "block";
    infoBox.innerHTML = "Connecting to ATIS &amp; Weather stations...";

    let atisText = "No Active ATIS on this server.";
    try {
        const atisRes = await fetch(`${API_URL}?action=atis&sessionId=${sessionId}&icao=${icao}`);
        const atisData = await atisRes.json();
        if (atisData.errorCode === 0 && atisData.result) atisText = atisData.result;
    } catch (e) {}

    const metarText = await fetchRealMetar(icao);

    infoBox.innerHTML = `
        <div style="margin-bottom:8px;"><strong style="color:var(--neon-cyan);">IF ATIS:</strong><br>${atisText}</div>
        <div style="border-top:1px dashed rgba(255,255,255,0.2); padding-top:8px;"><strong style="color:#00FF00;">REAL METAR:</strong><br><span style="font-family:monospace;">${metarText}</span></div>
    `;
    btn.style.display = "none";
}

function mapAircraftToSimbriefCode(acName) {
    const n = (acName || "").toUpperCase();
    if (n.includes("777-300") || n.includes("77W")) return "B77W";
    if (n.includes("777-200") || n.includes("77L")) return "B77L";
    if (n.includes("787-10")) return "B78X";
    if (n.includes("787-9")) return "B789";
    if (n.includes("787-8")) return "B788";
    if (n.includes("747-8")) return "B748";
    if (n.includes("747-400")) return "B744";
    if (n.includes("737-800")) return "B738";
    if (n.includes("737-900")) return "B739";
    if (n.includes("737 MAX")) return "B38M";
    if (n.includes("A350-900")) return "A359";
    if (n.includes("A350-1000")) return "A35K";
    if (n.includes("A380")) return "A388";
    if (n.includes("A330-900")) return "A339";
    if (n.includes("A330-300")) return "A333";
    if (n.includes("A321")) return "A321";
    if (n.includes("A320")) return "A320";
    if (n.includes("A319")) return "A319";
    if (n.includes("E190")) return "E190";
    if (n.includes("CRJ")) return "CRJ9";
    return "B77W";
}

async function generateFlightBriefing() {
    const resultsDiv = document.getElementById("planner-results");
    resultsDiv.innerHTML = `<div style="text-align:center; padding:20px; color:var(--neon-cyan);">AI Dispatcher is analyzing active ATC networks and live weather...</div>`;

    let activeAirports = [...new Set(atcData.filter(a => a.type !== 6 && a.airportName && a.airportName.length === 4).map(a => a.airportName.toUpperCase()))];
    if (activeAirports.length < 2) {
        activeAirports = ["KJFK", "KLAX", "EGLL", "OMDB", "EDDF", "RJTT", "LFPG", "LTFM"];
    }

    activeAirports.sort(() => 0.5 - Math.random());
    let dep = activeAirports[0];
    let arr = activeAirports[1];

    let myUsername = localStorage.getItem("if_username");
    let simbriefId = localStorage.getItem("if_simbrief_id") || "";
    let myAircraft = "Boeing 777-300ER";
    let myCallsign = "ORB" + Math.floor(100 + Math.random() * 899);

    if (myUsername) {
        const foundFlight = flightsData.find(f => f.username && f.username.toLowerCase() === myUsername.toLowerCase());
        if (foundFlight) {
            if (foundFlight.aircraftName) myAircraft = foundFlight.aircraftName;
            if (foundFlight.callsign) myCallsign = foundFlight.callsign;
        }
    }

    const [depMetar, arrMetar] = await Promise.all([
        fetchRealMetar(dep),
        fetchRealMetar(arr)
    ]);

    let cleanRoute = "DCT";
    if ((dep === "KJFK" && arr === "KLAX") || (dep === "KLAX" && arr === "KJFK")) cleanRoute = "ELIOT BETTE MERIT KEPEC";
    else if ((dep === "EGLL" && arr === "EDDF") || (dep === "EDDF" && arr === "EGLL")) cleanRoute = "CLN DVR UL9 DIKAS UL607 TRACT";
    else if ((dep === "LTFM" && arr === "EGLL") || (dep === "EGLL" && arr === "LTFM")) cleanRoute = "VADEN UL610 BUDOP UL602 RKN";

    const acIcao = mapAircraftToSimbriefCode(myAircraft);

    currentGeneratedPlan = {
        orig: dep,
        dest: arr,
        route: cleanRoute,
        type: acIcao,
        aircraftName: myAircraft,
        callsign: myCallsign,
        simbriefId: simbriefId
    };

    const approveBtnLabel = simbriefId
        ? `Approve &amp; Dispatch to SimBrief (${simbriefId})`
        : `Approve &amp; Open in SimBrief`;

    resultsDiv.innerHTML = `
        <div style="background:rgba(255,255,255,0.03); border:1px solid var(--neon-cyan); padding:22px; border-radius:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:15px; border-bottom:1px solid rgba(255,255,255,0.1); padding-bottom:10px; flex-wrap:wrap; gap:10px;">
                <div>
                    <span style="font-size:11px; color:var(--neon-pink); font-weight:bold; text-transform:uppercase;">AI Dispatch Result</span>
                    <h3 style="margin:5px 0 0 0; color:var(--neon-cyan); font-size:20px;">${dep} &#8594; ${arr}</h3>
                </div>
                <div style="text-align:right;">
                    <span style="font-size:11px; color:var(--text-muted);">Assigned Aircraft</span><br>
                    <strong style="color:#ffffff; font-size:13px;">${myAircraft} (${acIcao})</strong>
                </div>
            </div>

            <div style="margin-bottom:15px; background:rgba(0,0,0,0.45); padding:12px; border-radius:8px; border:1px solid rgba(255,255,255,0.06);">
                <span style="font-size:11px; color:var(--text-muted);">Suggested Flight Plan &amp; Waypoints</span>
                <div style="font-family:monospace; font-size:13px; color:var(--neon-cyan); margin-top:5px;">${dep} ${cleanRoute} ${arr} (FL360)</div>
            </div>

            <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:12px;">
                <div style="background:rgba(0,0,0,0.45); padding:10px; border-radius:6px; border-left:3px solid #00FF00;">
                    <span style="font-size:10px; color:var(--text-muted);">DEPARTURE METAR (${dep})</span>
                    <div style="font-family:monospace; font-size:11px; color:#e2e8f0; margin-top:4px; word-break:break-all;">${depMetar}</div>
                </div>
                <div style="background:rgba(0,0,0,0.45); padding:10px; border-radius:6px; border-left:3px solid var(--neon-pink);">
                    <span style="font-size:10px; color:var(--text-muted);">ARRIVAL METAR (${arr})</span>
                    <div style="font-family:monospace; font-size:11px; color:#e2e8f0; margin-top:4px; word-break:break-all;">${arrMetar}</div>
                </div>
            </div>

            <div class="planner-actions-row">
                <button class="btn-approve-sb" onclick="approveAndSendToSimbrief()">${approveBtnLabel}</button>
                <button class="btn-change-route" onclick="generateFlightBriefing()">Change Route</button>
            </div>
        </div>
    `;
}

function approveAndSendToSimbrief() {
    if (!currentGeneratedPlan) return;
    const p = currentGeneratedPlan;
    const params = new URLSearchParams({
        orig: p.orig,
        dest: p.dest,
        type: p.type,
        route: p.route,
        fltnum: p.callsign.replace(/[^0-9]/g, "") || "101",
        airline: p.callsign.replace(/[^A-Z]/gi, "").slice(0, 3) || "ORB"
    });
    if (p.simbriefId) params.set("userid", p.simbriefId);
    window.open(`https://dispatch.simbrief.com/options/custom?${params.toString()}`, "_blank", "noopener,noreferrer");
}

function renderLeaderboard(searchTerm) {
    const activeAtcPoints = [];
    const activeAtcIcaos = new Set();

    atcData.forEach(a => {
        if (a.type !== 6 && a.airportName && a.airportName.length === 4) {
            const icao = a.airportName.toUpperCase();
            activeAtcIcaos.add(icao);
            if (a.latitude != null && a.longitude != null) {
                activeAtcPoints.push({ icao, lat: Number(a.latitude), lon: Number(a.longitude) });
            } else if (AIRPORT_COORDS[icao]) {
                activeAtcPoints.push({ icao, lat: AIRPORT_COORDS[icao][0], lon: AIRPORT_COORDS[icao][1] });
            }
        }
    });

    const voMap = {};
    const hubCounts = {};

    flightsData.forEach(flight => {
        const vo = flight.virtualOrganization;
        if (!vo || vo.trim() === "" || vo.toLowerCase() === "unknown") return;

        if (!voMap[vo]) {
            voMap[vo] = { count: 0, pilots: new Set(), atcOps: 0, flightsList: [] };
        }
        voMap[vo].count++;
        voMap[vo].pilots.add(flight.userId || flight.username || flight.callsign);
        voMap[vo].flightsList.push(flight);

        const orig = (flight.originAirport || "").toUpperCase();
        const dest = (flight.destinationAirport || "").toUpperCase();

        let inAtcAirspace = activeAtcIcaos.has(orig) || activeAtcIcaos.has(dest);

        if (!inAtcAirspace && flight.latitude != null && flight.longitude != null) {
            const fLat = Number(flight.latitude);
            const fLon = Number(flight.longitude);
            for (let i = 0; i < activeAtcPoints.length; i++) {
                if (calculateDistanceNM(fLat, fLon, activeAtcPoints[i].lat, activeAtcPoints[i].lon) <= 35) {
                    inAtcAirspace = true;
                    break;
                }
            }
        }

        if (inAtcAirspace) voMap[vo].atcOps++;

        [orig, dest].forEach(icao => {
            if (icao && icao.length === 4 && icao !== "N/A") {
                if (!hubCounts[icao]) hubCounts[icao] = {};
                hubCounts[icao][vo] = (hubCounts[icao][vo] || 0) + 1;
            }
        });
    });

    const voDominatedHubs = {};
    Object.entries(hubCounts).forEach(([icao, counts]) => {
        const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
        if (sorted.length > 0 && sorted[0][1] >= 2) {
            const leaderVo = sorted[0][0];
            if (!voDominatedHubs[leaderVo]) voDominatedHubs[leaderVo] = [];
            voDominatedHubs[leaderVo].push(icao);
        }
    });

    let scoredVOs = Object.entries(voMap).map(([vo, stats]) => ({
        name: vo,
        flights: stats.count,
        pilots: stats.pilots.size,
        atcOps: stats.atcOps,
        hubs: voDominatedHubs[vo] || [],
        score: (stats.count * 2) + (stats.pilots.size * 3) + (stats.atcOps * 5),
        flightsList: stats.flightsList
    }));

    scoredVOs.sort((a, b) => b.score - a.score);
    scoredVOs.forEach((item, idx) => { item.rank = idx + 1; });

    const rivalryEl = document.getElementById("vo-rivalry-banner");
    if (rivalryEl) {
        if (scoredVOs.length >= 2 && (scoredVOs[0].score - scoredVOs[1].score) <= 15) {
            const diff = scoredVOs[0].score - scoredVOs[1].score;
            rivalryEl.innerHTML = `<strong>Rivalry Alert:</strong> ${scoredVOs[0].name} leads ${scoredVOs[1].name} by only <strong>${diff} pts</strong>`;
            rivalryEl.classList.remove("hidden");
        } else {
            rivalryEl.classList.add("hidden");
        }
    }

    if (searchTerm) {
        scoredVOs = scoredVOs.filter(vo => vo.name.toLowerCase().includes(searchTerm));
    }

    const tbody = document.getElementById("vo-tbody");
    if (!tbody) return;
    if (scoredVOs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">No Virtual Organizations found.</td></tr>`;
        return;
    }

    const fragment = document.createDocumentFragment();
    scoredVOs.slice(0, 100).forEach((entry) => {
        let rankStr = `${entry.rank}.`;
        if (entry.rank === 1) rankStr = `<span class="medal-1">1st</span>`;
        if (entry.rank === 2) rankStr = `<span class="medal-2">2nd</span>`;
        if (entry.rank === 3) rankStr = `<span class="medal-3">3rd</span>`;

        const hubBadgeHtml = entry.hubs.length > 0
            ? `<span class="hub-badge">${entry.hubs[0]} HUB LEADER</span>`
            : "";

        const tr = document.createElement("tr");
        tr.onclick = () => openVADetails(entry);
        tr.innerHTML = `
            <td style="font-weight:bold;">${rankStr}</td>
            <td style="color:var(--neon-cyan); font-weight:bold;">${entry.name} ${hubBadgeHtml} &#9662;</td>
            <td>${entry.flights}</td>
            <td>${entry.pilots}</td>
            <td style="color:#00FF00; font-weight:bold;">${entry.atcOps}</td>
            <td style="color:var(--neon-pink); font-weight:bold; font-size:15px;">${entry.score} Pts</td>
        `;
        fragment.appendChild(tr);
    });
    tbody.innerHTML = "";
    tbody.appendChild(fragment);
}

function openVADetails(entry) {
    document.getElementById("va-panel-title").innerText = entry.name;
    document.getElementById("va-rank-badge").innerText = `Rank #${entry.rank || "-"}`;
    document.getElementById("va-stat-flights").innerText = entry.flights;
    document.getElementById("va-stat-pilots").innerText = entry.pilots;
    document.getElementById("va-stat-atc").innerText = entry.atcOps || 0;
    document.getElementById("va-stat-score").innerText = `${entry.score} Pts`;

    const hubEl = document.getElementById("va-hub-badge");
    if (hubEl) {
        hubEl.innerText = (entry.hubs && entry.hubs.length > 0)
            ? `Hub Dominance: ${entry.hubs.join(", ")}`
            : "Active Global Operations";
    }

    const pilotCounts = {};
    if (entry.flightsList) {
        entry.flightsList.forEach(f => {
            const pName = f.username || f.callsign || "Unknown Pilot";
            pilotCounts[pName] = (pilotCounts[pName] || 0) + 1;
        });
    }
    const sortedPilots = Object.entries(pilotCounts).sort((a, b) => b[1] - a[1]);
    document.getElementById("va-top-pilot").innerText = sortedPilots.length > 0
        ? `${sortedPilots[0][0]} (${sortedPilots[0][1]} active flights)`
        : "No active flights";

    const listDiv = document.getElementById("va-pilots-list");
    if (entry.flightsList && entry.flightsList.length > 0) {
        listDiv.innerHTML = entry.flightsList.slice(0, 60).map(f => `
            <div style="background:rgba(0,0,0,0.45); padding:10px; border-radius:6px; border:1px solid rgba(255,255,255,0.08); display:flex; justify-content:space-between; align-items:center;">
                <div>
                    <strong style="color:var(--neon-cyan);">${f.callsign}</strong><br>
                    <span style="font-size:11px; color:#cbd5e1;">${f.username || "Pilot"} • ${f.aircraftName || ""}</span>
                </div>
                <div style="text-align:right; font-size:11px; color:#00FF00;">
                    ${Math.round(f.altitude || 0)} ft • ${Math.round(f.speed || 0)} kts
                </div>
            </div>
        `).join("");
    } else {
        listDiv.innerHTML = `<div style="color:var(--text-muted); text-align:center;">No active flights for this VA.</div>`;
    }

    openPanel("va-side-panel");
}

function downloadVACard() {
    const card = document.getElementById("va-card-export");
    const vaName = document.getElementById("va-panel-title").innerText.replace(/[^a-zA-Z0-9]/g, "_");
    html2canvas(card, { backgroundColor: null, scale: 2, useCORS: true }).then(canvas => {
        const link = document.createElement("a");
        link.download = `OrbitLive_VA_${vaName}.png`;
        link.href = canvas.toDataURL("image/png");
        link.click();
    });
}

function openPanel(panelId) {
    document.querySelectorAll(".side-panel").forEach(p => p.classList.remove("active"));
    document.getElementById(panelId).classList.add("active");
    document.getElementById("panel-overlay").classList.add("active");
}

function closeSidePanels() {
    closeMap();
    document.querySelectorAll(".side-panel").forEach(p => p.classList.remove("active"));
    document.getElementById("panel-overlay").classList.remove("active");
}

function updatePilotCardRouteUI(f) {
    document.getElementById("pc-origin").innerText = f.originAirport || "N/A";
    document.getElementById("pc-dest").innerText = f.destinationAirport || "N/A";

    const wpList = document.getElementById("pc-waypoints-list");
    if (Array.isArray(f.waypoints) && f.waypoints.length > 0) {
        wpList.innerHTML = f.waypoints.map(wp => {
            const label = typeof wp === "string" ? wp : (wp.name || wp.ident || "WPT");
            return `<li class="wp-item">${label}</li>`;
        }).join("");
    } else {
        wpList.innerHTML = `<li class="wp-item">No waypoints reported</li>`;
    }
}

function openPilotCard(f) {
    closeMap();
    currentSelectedFlight = f;
    document.getElementById("pc-callsign").innerText = f.callsign || "Unknown";
    document.getElementById("pc-va").innerText = f.virtualOrganization || "-";
    document.getElementById("pc-username").innerText = `Pilot: ${f.username || "Guest"}`;
    document.getElementById("pc-ac").innerText = f.aircraftName || "-";
    document.getElementById("pc-livery").innerText = f.liveryName || "-";
    document.getElementById("pc-alt").innerText = `${Math.round(f.altitude || 0)} ft`;
    document.getElementById("pc-spd").innerText = `${Math.round(f.speed || 0)} kts`;
    document.getElementById("pc-srv").innerText = f.serverName || "Unknown Server";

    updatePilotCardRouteUI(f);

    if (!f._planFetched) {
        document.getElementById("pc-origin").innerText = f.originAirport && f.originAirport !== "N/A" ? f.originAirport : "Loading...";
        document.getElementById("pc-dest").innerText = f.destinationAirport && f.destinationAirport !== "N/A" ? f.destinationAirport : "Loading...";
        document.getElementById("pc-waypoints-list").innerHTML = `<li class="wp-item">Fetching flight plan...</li>`;
        fetchSingleFlightPlan(f).then(() => {
            if (currentSelectedFlight && currentSelectedFlight.flightId === f.flightId) {
                updatePilotCardRouteUI(f);
            }
        });
    }

    document.getElementById("live-stats-container").classList.add("hidden");
    const btnStats = document.getElementById("btn-load-stats");
    btnStats.innerText = "Load Live Stats";
    btnStats.disabled = false;

    const btnMap = document.getElementById("btn-show-map");
    if (btnMap) {
        const lat = parseFloat(f.latitude);
        const lon = parseFloat(f.longitude);
        btnMap.style.display = (!isNaN(lat) && !isNaN(lon)) ? "block" : "none";
    }

    openPanel("pilot-side-panel");
}

function showFlightOnMap() {
    if (!currentSelectedFlight) return;
    const lat = parseFloat(currentSelectedFlight.latitude);
    const lon = parseFloat(currentSelectedFlight.longitude);

    if (isNaN(lat) || isNaN(lon)) {
        showToast("Flight coordinates unavailable.");
        return;
    }

    if (typeof L === "undefined") {
        showToast("Map library could not be loaded.");
        return;
    }

    const orig = currentSelectedFlight.originAirport && currentSelectedFlight.originAirport !== "Loading"
        ? currentSelectedFlight.originAirport : "N/A";
    const dest = currentSelectedFlight.destinationAirport && currentSelectedFlight.destinationAirport !== "Loading"
        ? currentSelectedFlight.destinationAirport : "N/A";

    const mapContainer = document.getElementById("flight-map-container");
    const mapTitle = document.getElementById("map-modal-title");
    if (mapTitle) {
        mapTitle.innerText = `Flight Radar — ${currentSelectedFlight.callsign || "Aircraft"} (${orig} to ${dest})`;
    }

    mapContainer.classList.remove("hidden");

    if (!leafletMap) {
        leafletMap = L.map("flight-map").setView([lat, lon], 6);

        L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
            attribution: "Tiles &copy; Esri",
            maxZoom: 16
        }).addTo(leafletMap);

        L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", {
            maxZoom: 16
        }).addTo(leafletMap);
    } else {
        leafletMap.setView([lat, lon], 6);
    }

    leafletMap.eachLayer((layer) => {
        if (layer instanceof L.Marker || layer instanceof L.Polyline) {
            leafletMap.removeLayer(layer);
        }
    });

    let distText = "N/A";
    let destCoord = currentSelectedFlight.destCoords || AIRPORT_COORDS[(dest || "").toUpperCase()] || null;
    if (destCoord && Array.isArray(destCoord) && destCoord.length === 2) {
        const nm = calculateDistanceNM(lat, lon, destCoord[0], destCoord[1]);
        distText = `${nm} NM`;
    }

    const heading = Number(currentSelectedFlight.heading || 0);
    const callsign = currentSelectedFlight.callsign || "AIRCRAFT";

    const planeHtml = `
        <div class="plane-marker-wrap" style="text-align:center;">
            <svg width="28" height="28" viewBox="0 0 24 24" style="transform: rotate(${heading}deg); filter: drop-shadow(0 0 6px rgba(0,245,212,0.85));">
                <path fill="#00F5D4" d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
            </svg>
            <div style="background:rgba(7,10,17,0.85); color:#00F5D4; font-size:10px; font-weight:800; padding:1px 5px; border-radius:4px; border:1px solid #00F5D4;">${callsign}</div>
        </div>
    `;

    const planeIcon = L.divIcon({
        className: "custom-plane-icon",
        html: planeHtml,
        iconSize: [70, 46],
        iconAnchor: [35, 14]
    });

    const popupHtml = `
        <div style="min-width:170px; color:#0f172a;">
            <div style="font-weight:900; font-size:14px; border-bottom:1px solid #cbd5e1; padding-bottom:4px; margin-bottom:6px;">
                ${callsign}
            </div>
            <div>Pilot: <strong>${currentSelectedFlight.username || "Unknown"}</strong></div>
            <div>Aircraft: <strong>${currentSelectedFlight.aircraftName || "-"}</strong></div>
            <div>Route: <strong>${orig} &#8594; ${dest}</strong></div>
            <div>Altitude: <strong>${Math.round(currentSelectedFlight.altitude || 0)} ft</strong></div>
            <div>Speed: <strong>${Math.round(currentSelectedFlight.speed || 0)} kts</strong></div>
            <div>Heading: <strong>${Math.round(heading)}°</strong></div>
            <div>Dist to Dest: <strong>${distText}</strong></div>
        </div>
    `;

    L.marker([lat, lon], { icon: planeIcon })
        .addTo(leafletMap)
        .bindPopup(popupHtml);

    if (Array.isArray(currentSelectedFlight.waypoints) && currentSelectedFlight.waypoints.length > 0) {
        const routePoints = [[lat, lon]];
        currentSelectedFlight.waypoints.forEach(wp => {
            if (wp && wp.latitude != null && wp.longitude != null) {
                routePoints.push([parseFloat(wp.latitude), parseFloat(wp.longitude)]);
            }
        });
        if (routePoints.length > 1) {
            L.polyline(routePoints, { color: "#00F5D4", weight: 2, dashArray: "6, 6", opacity: 0.85 }).addTo(leafletMap);
        }
    }

    setTimeout(() => {
        if (leafletMap) {
            leafletMap.invalidateSize();
            leafletMap.setView([lat, lon], 6);
        }
    }, 150);
}

function closeMap() {
    const el = document.getElementById("flight-map-container");
    if (el) el.classList.add("hidden");
}

function toggleWaypoints() {
    document.getElementById("waypoints-container").classList.toggle("open");
}

async function loadPilotStats() {
    if (!currentSelectedFlight || !currentSelectedFlight.userId) {
        document.getElementById("btn-load-stats").innerText = "Stats Unavailable";
        return;
    }
    const btn = document.getElementById("btn-load-stats");
    btn.innerText = "Loading...";
    btn.disabled = true;

    try {
        const res = await fetch(`${API_URL}?action=stats&userId=${currentSelectedFlight.userId}`);
        const data = await res.json();
        if (data.result && data.result.length > 0) {
            const stats = data.result[0];
            document.getElementById("stat-grade").innerText = `Grade ${stats.grade || "-"}`;
            document.getElementById("stat-time").innerText = `${Math.round((stats.flightTime || 0) / 60)} hrs`;
            document.getElementById("stat-landings").innerText = stats.landingCount || 0;
            document.getElementById("live-stats-container").classList.remove("hidden");
            btn.innerText = "Stats Loaded";
        } else {
            btn.innerText = "Stats Unavailable";
        }
    } catch (e) {
        btn.innerText = "Error Loading Stats";
    }
}

function updateCardBg() {
    const c1 = document.getElementById("cardColor1").value;
    const c2 = document.getElementById("cardColor2").value;
    document.getElementById("pilot-card-export").style.background = `linear-gradient(135deg, ${c1}, ${c2})`;
}

function downloadPilotCard() {
    const card = document.getElementById("pilot-card-export");
    const cs = document.getElementById("pc-callsign").innerText;
    html2canvas(card, { backgroundColor: null, scale: 2, useCORS: true }).then(canvas => {
        const link = document.createElement("a");
        link.download = `OrbitLive_${cs}.png`;
        link.href = canvas.toDataURL("image/png");
        link.click();
    });
}

function openSettingsPanel() {
    openPanel("profile-side-panel");
    updateOAuthUI();
    const savedUser = localStorage.getItem("if_username");
    const savedSb = localStorage.getItem("if_simbrief_id") || "";

    if (savedUser) {
        document.getElementById("settings-view").classList.add("hidden");
        document.getElementById("profile-view").classList.remove("hidden");
        const sbEdit = document.getElementById("profSimbriefEdit");
        if (sbEdit) sbEdit.value = savedSb;
        const sbBadge = document.getElementById("prof-sb-badge");
        if (sbBadge) sbBadge.innerText = savedSb ? `SimBrief ID: ${savedSb}` : "SimBrief ID: Not linked";
        fetchProfileStats(savedUser);
    } else {
        document.getElementById("settings-view").classList.remove("hidden");
        document.getElementById("profile-view").classList.add("hidden");
        const sbInput = document.getElementById("simbriefIdInput");
        if (sbInput) sbInput.value = savedSb;
    }
}

function openProfilePanel() { openSettingsPanel(); }

function saveProfileSettings() {
    const input = document.getElementById("ifUsernameInput").value.trim();
    const sbInput = document.getElementById("simbriefIdInput").value.trim();
    if (sbInput) localStorage.setItem("if_simbrief_id", sbInput);
    if (input) {
        localStorage.setItem("if_username", input);
        openSettingsPanel();
    }
}

function updateSimbriefOnly() {
    const val = document.getElementById("profSimbriefEdit").value.trim();
    if (val) localStorage.setItem("if_simbrief_id", val);
    else localStorage.removeItem("if_simbrief_id");
    const sbBadge = document.getElementById("prof-sb-badge");
    if (sbBadge) sbBadge.innerText = val ? `SimBrief ID: ${val}` : "SimBrief ID: Not linked";
    showToast("SimBrief ID updated");
}

function logoutProfile() {
    const savedUser = localStorage.getItem("if_username");
    if (savedUser) localStorage.removeItem(CACHE_KEYS.PROFILE_PREFIX + savedUser.toLowerCase());
    localStorage.removeItem("if_username");
    openSettingsPanel();
}

async function fetchProfileStats(username) {
    document.getElementById("prof-name").innerText = username;
    const logContainer = document.getElementById("prof-logbook");
    const cacheKey = CACHE_KEYS.PROFILE_PREFIX + username.toLowerCase();
    const cachedProf = getCache(cacheKey, ROUTE_TTL_MS, false);

    if (cachedProf && cachedProf.data) {
        renderProfileData(cachedProf.data.statsData, cachedProf.data.careerData);
        return;
    }

    document.getElementById("prof-va").innerText = "Loading stats...";
    logContainer.innerHTML = "<div style='color:var(--text-muted); text-align:center;'>Loading flight logs...</div>";

    try {
        const [resStats, resCareer] = await Promise.all([
            fetch(`${API_URL}?action=stats&username=${encodeURIComponent(username)}`),
            fetch(`${API_URL}?action=career&username=${encodeURIComponent(username)}`)
        ]);

        const dataStats = await resStats.json();
        const dataCareer = await resCareer.json();

        setCache(cacheKey, { statsData: dataStats, careerData: dataCareer });
        renderProfileData(dataStats, dataCareer);
    } catch (e) {
        document.getElementById("prof-va").innerText = "Error fetching stats.";
        logContainer.innerHTML = "<div style='color:#FF4D6D; text-align:center;'>Database connection error.</div>";
    }
}

function renderProfileData(dataStats, dataCareer) {
    const logContainer = document.getElementById("prof-logbook");

    if (dataStats && dataStats.result && dataStats.result.length > 0) {
        const stats = dataStats.result[0];
        document.getElementById("prof-va").innerText = stats.virtualOrganization || "No Virtual Organization";
        document.getElementById("prof-grade").innerText = stats.grade || "-";
        document.getElementById("prof-time").innerText = `${Math.round((stats.flightTime || 0) / 60)} hrs`;
        document.getElementById("prof-landings").innerText = stats.landingCount || 0;
        document.getElementById("prof-atc").innerText = stats.atcOperations || 0;
    } else {
        document.getElementById("prof-va").innerText = "User not found on Live API.";
    }

    if (dataCareer && dataCareer.result && dataCareer.result.length > 0) {
        logContainer.innerHTML = dataCareer.result.map(log => `
            <div style="background:rgba(255,255,255,0.05); padding:10px; margin-bottom:8px; border-left:3px solid var(--neon-cyan); border-radius:4px;">
                <div style="font-weight:bold; color:var(--neon-cyan); margin-bottom:4px; font-size:14px;">${log.origin} &#8594; ${log.destination}</div>
                <div style="color:#cbd5e1; display:flex; justify-content:space-between;">
                    <span>${log.aircraft}</span>
                    <span style="color:var(--neon-pink); font-weight:bold;">${log.callsign}</span>
                </div>
                <div style="color:var(--text-muted); font-size:10px; margin-top:6px; border-top:1px dashed rgba(255,255,255,0.1); padding-top:4px;">
                    ${new Date(log.created_at).toLocaleDateString()} - OrbitLive Auto-PIREP
                </div>
            </div>
        `).join("");
    } else {
        logContainer.innerHTML = "<div style='color:var(--text-muted); text-align:center;'>No flights logged yet. Complete a flight to see it here.</div>";
    }
}

let myLastFlightState = null;
let lastLoggedFlightId = null;

function checkAutoPirep(allFlights) {
    const myUsername = localStorage.getItem("if_username");
    if (!myUsername) return;

    const myFlight = allFlights.find(f => (f.username || "").toLowerCase() === myUsername.toLowerCase());
    if (!myFlight) {
        myLastFlightState = null;
        return;
    }

    if (myFlight.altitude > 2000) {
        myLastFlightState = "airborne";
    } else if (myLastFlightState === "airborne" && myFlight.altitude < 100 && myFlight.speed < 50 && lastLoggedFlightId !== myFlight.flightId) {
        myLastFlightState = "landed";
        lastLoggedFlightId = myFlight.flightId;
        logFlightToSupabase(myFlight);
    }
}

async function logFlightToSupabase(f) {
    if (!f.originAirport || f.originAirport === "Loading" || f.originAirport === "N/A") return;

    const payload = {
        user_id: f.userId || "0000",
        username: f.username,
        callsign: f.callsign,
        vo_name: f.virtualOrganization,
        aircraft: f.aircraftName,
        origin: f.originAirport,
        destination: f.destinationAirport,
        flight_time: 0,
        landing_rate: 0
    };

    try {
        await fetch(`${API_URL}?action=career`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        localStorage.removeItem(CACHE_KEYS.PROFILE_PREFIX + payload.username.toLowerCase());
        if (!document.getElementById("profile-view").classList.contains("hidden")) {
            fetchProfileStats(payload.username);
        }
    } catch (e) {
        console.error("PIREP Error:", e);
    }
}

// =========================================================
// APPEARANCE STUDIO (CONTRAST-SAFE RGB & ATMOSPHERE)
// =========================================================
let atmoAnimId = null;
let atmoParticles = [];
let currentAtmoMode = "none";

function setOrbitTheme(themeName) {
    const valid = ["rgb", "crimson", "christmas", "aurora"];
    document.body.classList.remove("theme-rgb", "theme-crimson", "theme-christmas", "theme-aurora");
    if (valid.includes(themeName)) {
        document.body.classList.add(`theme-${themeName}`);
    } else {
        themeName = "default";
    }
    localStorage.setItem("orbitlive_theme", themeName);

    document.querySelectorAll(".theme-btn[data-theme]").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-theme") === themeName);
    });

    if (themeName === "christmas" && currentAtmoMode === "none") {
        setAtmosphereEffect("snow");
    }
}

function setAtmosphereEffect(mode) {
    const canvas = document.getElementById("atmosphere-canvas");
    currentAtmoMode = ["snow", "stars"].includes(mode) ? mode : "none";
    localStorage.setItem("orbitlive_atmo", currentAtmoMode);

    document.querySelectorAll(".atmo-btn[data-atmo]").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-atmo") === currentAtmoMode);
    });

    if (!canvas) return;

    if (atmoAnimId) {
        cancelAnimationFrame(atmoAnimId);
        atmoAnimId = null;
    }

    if (currentAtmoMode === "none") {
        canvas.classList.add("hidden");
        return;
    }

    canvas.classList.remove("hidden");
    const ctx = canvas.getContext("2d");

    const resizeCanvas = () => {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
    };
    resizeCanvas();
    window.onresize = resizeCanvas;

    const count = window.innerWidth < 768 ? 45 : 85;
    atmoParticles = Array.from({ length: count }, () => ({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        r: currentAtmoMode === "snow" ? (Math.random() * 2.3 + 0.8) : (Math.random() * 1.4 + 0.4),
        speedY: currentAtmoMode === "snow" ? (Math.random() * 1.1 + 0.35) : (Math.random() * 0.25 + 0.05),
        driftX: currentAtmoMode === "snow" ? ((Math.random() - 0.5) * 0.45) : 0,
        alpha: Math.random() * 0.55 + 0.25,
        phase: Math.random() * Math.PI * 2
    }));

    const renderFrame = () => {
        if (currentAtmoMode === "none") return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        for (let i = 0; i < atmoParticles.length; i++) {
            const p = atmoParticles[i];
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);

            if (currentAtmoMode === "snow") {
                ctx.fillStyle = `rgba(225, 245, 255, ${p.alpha})`;
                ctx.fill();
                p.y += p.speedY;
                p.x += p.driftX + Math.sin(p.y * 0.015) * 0.22;
            } else {
                const twinkle = 0.35 + Math.abs(Math.sin(Date.now() * 0.002 + p.phase)) * 0.65;
                ctx.fillStyle = `rgba(200, 235, 255, ${p.alpha * twinkle})`;
                ctx.fill();
                p.y += p.speedY;
            }

            if (p.y > canvas.height + 5) {
                p.y = -5;
                p.x = Math.random() * canvas.width;
            }
            if (p.x > canvas.width) p.x = 0;
            if (p.x < 0) p.x = canvas.width;
        }
        atmoAnimId = requestAnimationFrame(renderFrame);
    };

    renderFrame();
}

(function initSavedAppearance() {
    const savedTheme = localStorage.getItem("orbitlive_theme") || "default";
    const savedAtmo = localStorage.getItem("orbitlive_atmo") || "none";
    setOrbitTheme(savedTheme);
    if (savedAtmo !== "none") setAtmosphereEffect(savedAtmo);
})();
