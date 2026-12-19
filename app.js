const API_URL = "https://orbtlive.vercel.app/api/flights";
const CACHE_TTL_MS = 4.5 * 60 * 1000; // 4.5 dakika önbellek süresi
const CACHE_KEYS = {
    MAIN: "orbitlive_cache_main_v3",
    ROUTES: "orbitlive_cache_routes_v3",
    PROFILE_PREFIX: "orbitlive_cache_prof_"
};

// Popüler havalimanı koordinatları (Kalan mesafe NM hesabı ve AI Planner için)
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
let routeScannerRunning = false;
let currentGeneratedPlan = null;

function showToast(msg) {
    const el = document.getElementById("toast-banner");
    if (!el) return;
    el.innerText = msg;
    el.classList.remove("hidden");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add("hidden"), 2800);
}

// --- MESAFE (NAUTICAL MILES) HESABI ---
function calculateDistanceNM(lat1, lon1, lat2, lon2) {
    const toRad = deg => (deg * Math.PI) / 180;
    const R_NM = 3440.065;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R_NM * c);
}

// --- ÖNBELLEK (CACHE) YÖNETİMİ ---
function getCache(key) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.timestamp) return null;
        if (Date.now() - parsed.timestamp > CACHE_TTL_MS) {
            localStorage.removeItem(key);
            return null;
        }
        return parsed;
    } catch (e) {
        return null;
    }
}

function setCache(key, data) {
    try {
        localStorage.setItem(key, JSON.stringify({
            timestamp: Date.now(),
            data: data
        }));
    } catch (e) {
        console.warn("Cache storage limit reached");
    }
}

function updateCacheTimerUI() {
    const timerEl = document.getElementById("cache-timer");
    const refreshBtn = document.getElementById("btn-smart-refresh");
    const cached = getCache(CACHE_KEYS.MAIN);

    if (!cached) {
        if (timerEl) timerEl.innerText = "• Sync Ready";
        if (refreshBtn) {
            refreshBtn.classList.remove("refresh-locked");
            refreshBtn.classList.add("refresh-ready");
        }
        return;
    }

    const remainingSec = Math.max(0, Math.ceil((CACHE_TTL_MS - (Date.now() - cached.timestamp)) / 1000));
    const min = Math.floor(remainingSec / 60);
    const sec = remainingSec % 60;
    if (timerEl) timerEl.innerText = `• Cache ${min}:${sec < 10 ? "0" : ""}${sec}`;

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

// AKILLI KİLİTLİ YENİLEME BUTONU: Süre dolmadıysa API'ye istek atmaz, önbellekten yeniler
function smartRefreshData() {
    const cached = getCache(CACHE_KEYS.MAIN);
    if (cached && cached.data) {
        const remainingSec = Math.ceil((CACHE_TTL_MS - (Date.now() - cached.timestamp)) / 1000);
        const min = Math.floor(remainingSec / 60);
        const sec = remainingSec % 60;
        applyFlightPayload(cached.data, false);
        showToast(`Cache active — next live sync available in ${min}m ${sec}s`);
        return;
    }
    showToast("Syncing live flight data...");
    fetchFlightData(true);
}

// --- ANA VERİ ÇEKİCİ (4.5 DK ÖNBELLEKLİ) ---
async function fetchFlightData(forceRefresh = false) {
    if (!forceRefresh) {
        const cached = getCache(CACHE_KEYS.MAIN);
        if (cached && cached.data) {
            applyFlightPayload(cached.data, true);
            updateCacheTimerUI();
            return;
        }
    }

    try {
        const res = await fetch(API_URL);
        if (!res.ok) return;
        const data = await res.json();
        setCache(CACHE_KEYS.MAIN, data);
        applyFlightPayload(data, true);
        updateCacheTimerUI();
    } catch (e) {
        console.error("Fetch Error:", e);
    }
}

function applyFlightPayload(data, allowRouteScan) {
    if (Array.isArray(data.result)) flightsData = data.result;
    if (Array.isArray(data.atc)) atcData = data.atc;

    const routeCache = getCache(CACHE_KEYS.ROUTES);
    const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};

    flightsData.forEach(f => {
        if (savedRoutes[f.flightId]) {
            f.originAirport = savedRoutes[f.flightId].origin;
            f.destinationAirport = savedRoutes[f.flightId].dest;
            f.waypoints = savedRoutes[f.flightId].waypoints || [];
            if (savedRoutes[f.flightId].destCoords) {
                f.destCoords = savedRoutes[f.flightId].destCoords;
            }
        } else {
            if (!f.originAirport) f.originAirport = "Loading";
            if (!f.destinationAirport) f.destinationAirport = "Loading";
        }
    });

    const countEl = document.getElementById("live-flight-count");
    if (countEl) countEl.innerText = `${flightsData.length} Flights`;

    updateAtcBadges();
    updateTrendingWidget();
    renderActiveTab();

    if (flightsData.length > 0) {
        checkAutoPirep(flightsData);
        if (allowRouteScan) {
            fillTrendsInBackground();
        }
    }
}

// --- ARKA PLAN ROTA TARAYICISI ---
async function fillTrendsInBackground() {
    if (routeScannerRunning) return;
    routeScannerRunning = true;

    try {
        const routeCache = getCache(CACHE_KEYS.ROUTES);
        const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};

        const missingRoutes = flightsData
            .filter(f => (!f.originAirport || f.originAirport === "Loading" || f.originAirport === "N/A") && f.sessionId && f.flightId)
            .slice(0, 40);

        if (missingRoutes.length === 0) {
            routeScannerRunning = false;
            return;
        }

        const payload = missingRoutes.map(f => ({ sessionId: f.sessionId, flightId: f.flightId }));

        const res = await fetch(`${API_URL}?action=batch_routes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (!res.ok) {
            routeScannerRunning = false;
            return;
        }
        const updates = await res.json();

        if (Array.isArray(updates)) {
            updates.forEach(u => {
                const origin = u.origin || "N/A";
                const dest = u.dest || "N/A";
                const wps = Array.isArray(u.waypoints) ? u.waypoints : [];
                let destCoords = u.destCoords || null;

                if (!destCoords && wps.length > 0) {
                    const lastWp = wps[wps.length - 1];
                    if (lastWp && lastWp.latitude != null && lastWp.longitude != null) {
                        destCoords = [parseFloat(lastWp.latitude), parseFloat(lastWp.longitude)];
                    }
                }

                savedRoutes[u.flightId] = { origin, dest, waypoints: wps, destCoords };

                const flt = flightsData.find(f => f.flightId === u.flightId);
                if (flt) {
                    flt.originAirport = origin;
                    flt.destinationAirport = dest;
                    flt.waypoints = wps;
                    if (destCoords) flt.destCoords = destCoords;
                }
            });
            setCache(CACHE_KEYS.ROUTES, savedRoutes);
            updateTrendingWidget();
            if (activeTab === "leaderboard") renderLeaderboard(document.getElementById("globalSearch").value.toLowerCase());

            if (currentSelectedFlight) {
                const updatedSel = flightsData.find(f => f.flightId === currentSelectedFlight.flightId);
                if (updatedSel) updatePilotCardRouteUI(updatedSel);
            }
        }
    } catch (e) {
        console.error("Route scan failed:", e);
    } finally {
        routeScannerRunning = false;
    }

    const remaining = flightsData.filter(f => f.originAirport === "Loading" && f.sessionId && f.flightId);
    if (remaining.length > 0) {
        setTimeout(() => fillTrendsInBackground(), 2000);
    }
}

// --- TEKİL UÇUŞ PLANI ÇEKİCİ (PİLOT KARTI AÇILDIĞINDA ANINDA ÇEKER) ---
async function fetchSingleFlightPlan(flight) {
    if (!flight || !flight.sessionId || !flight.flightId) return;
    try {
        const res = await fetch(`${API_URL}?action=flightplan&sessionId=${encodeURIComponent(flight.sessionId)}&flightId=${encodeURIComponent(flight.flightId)}`);
        if (!res.ok) return;
        const updates = await res.json();
        if (Array.isArray(updates) && updates.length > 0) {
            const u = updates[0];
            flight.originAirport = u.origin || "N/A";
            flight.destinationAirport = u.dest || "N/A";
            flight.waypoints = Array.isArray(u.waypoints) ? u.waypoints : [];
            flight.destCoords = u.destCoords || null;

            if (!flight.destCoords && flight.waypoints.length > 0) {
                const lastWp = flight.waypoints[flight.waypoints.length - 1];
                if (lastWp && lastWp.latitude != null && lastWp.longitude != null) {
                    flight.destCoords = [parseFloat(lastWp.latitude), parseFloat(lastWp.longitude)];
                }
            }

            const routeCache = getCache(CACHE_KEYS.ROUTES);
            const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};
            savedRoutes[flight.flightId] = {
                origin: flight.originAirport,
                dest: flight.destinationAirport,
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

fetchFlightData(false);
setInterval(() => fetchFlightData(false), 30000);

function updateAtcBadges() {
    const exp = atcData.filter(a => (a.serverName || "").toLowerCase().includes("expert")).length;
    const trn = atcData.filter(a => (a.serverName || "").toLowerCase().includes("training")).length;
    document.getElementById("badge-expert").innerText = `${exp} ATC`;
    document.getElementById("badge-training").innerText = `${trn} ATC`;
}

// --- MOBİL COLLAPSIBLE LIVE TRENDS ---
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
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");

    // Mobilde uçuş listesi dışındaki sekmelerde Live Trends yer kaplamasın
    const sidebar = document.getElementById("trends-sidebar");
    if (sidebar) {
        if (tabId === "atc" || tabId === "leaderboard" || tabId === "planner") {
            sidebar.classList.add("mobile-hidden-tab");
        } else {
            sidebar.classList.remove("mobile-hidden-tab");
        }
    }

    if (tabId === "atc") document.getElementById("tab-atc").classList.add("active");
    else if (tabId === "leaderboard") document.getElementById("tab-leaderboard").classList.add("active");
    else if (tabId === "planner") document.getElementById("tab-planner").classList.add("active");
    else document.getElementById("tab-flights").classList.add("active");

    if (tabId !== "planner") renderActiveTab();
}

// --- LIVE TRENDS (TOP AIRCRAFT & BUSIEST AIRPORTS DEP/ARR) ---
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
        if (orig && orig !== "N/A" && orig !== "LOADING" && orig !== "UNKNOWN" && orig.length >= 3) {
            if (!airportTraffic[orig]) airportTraffic[orig] = { dep: 0, arr: 0 };
            airportTraffic[orig].dep++;
        }

        const dest = (f.destinationAirport || "").trim().toUpperCase();
        if (dest && dest !== "N/A" && dest !== "LOADING" && dest !== "UNKNOWN" && dest.length >= 3) {
            if (!airportTraffic[dest]) airportTraffic[dest] = { dep: 0, arr: 0 };
            airportTraffic[dest].arr++;
        }
    });

    const topAc = Object.entries(acCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);

    // Sadece gerçek kalkış veya varışı olan meydanları göster (0 DEP / 0 ARR döngüsünü önler)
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
        aptEl.innerHTML = `<li><span class="muted">Scanning active flight plans...</span></li>`;
        if (mobileSummary) mobileSummary.innerText = "Scanning routes...";
    }
}

// --- SORTING & SEARCH ---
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
    searchTimeout = setTimeout(() => { renderActiveTab(); }, 250);
}

function renderActiveTab() {
    const searchTerm = document.getElementById("globalSearch").value.toLowerCase();
    if (activeTab === "leaderboard") renderLeaderboard(searchTerm);
    else if (activeTab === "atc") renderAtcTables(searchTerm);
    else renderFlightsTable(activeTab, searchTerm);
}

function renderFlightsTable(serverFilter, searchTerm) {
    let filtered = flightsData.filter(f => (f.serverName || "").toLowerCase().includes(serverFilter));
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
        tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">No flights found.</td></tr>`;
        return;
    }

    const fragment = document.createDocumentFragment();
    filtered.forEach(f => {
        const tr = document.createElement("tr");
        tr.onclick = () => openPilotCard(f);
        tr.innerHTML = `
            <td style="font-weight:bold; color:var(--neon-cyan);">${f.callsign || "-"}</td>
            <td>${f.username || "Unknown"}</td>
            <td>${f.aircraftName || "-"}</td>
            <td>${f.liveryName || "-"}</td>
            <td><span style="background:rgba(255,255,255,0.08); padding:3px 8px; border-radius:12px; font-size:11px;">${f.virtualOrganization || "-"}</span></td>
            <td>${Math.round(f.speed || 0)} kts</td>
            <td>${Math.round(f.altitude || 0)} ft</td>
        `;
        fragment.appendChild(tr);
    });
    tbody.innerHTML = "";
    tbody.appendChild(fragment);
}

// --- ATC DIRECTORY & METAR FIX ---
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
            html += `<div class="atc-group-title" style="margin-top:16px;">Local Airports</div>`;
            aptKeys.forEach(apt => {
                const sId = airports[apt][0].sessionId;
                const uniqueKey = `${srv}-${apt.replace(/[^a-zA-Z0-9]/g, "")}`;

                html += `
                    <div class="atc-airport-card">
                        <div class="atc-airport-header" onclick="toggleAtcAccordion('${uniqueKey}')">
                            <span>${apt} &#9662;</span> 
                            <span style="font-size:11px; color:var(--text-muted); font-weight:normal;">${airports[apt].length} Freq</span>
                        </div>
                        <div id="acc-${uniqueKey}" class="atc-facilities" style="display:none;">
                            <div style="margin-bottom:8px;">
                                <button id="btn-atis-${uniqueKey}" class="glass-submit-btn" style="padding:7px 12px; font-size:11px; width:100%; background:rgba(0,245,212,0.1); color:var(--neon-cyan); border:1px solid rgba(0,245,212,0.3);" onclick="loadAtisMetar('${sId}', '${apt}', '${uniqueKey}')">Fetch ATIS &amp; Real METAR</button>
                                <div id="info-${uniqueKey}" style="margin-top:8px; font-size:11px; color:#ccc; background:rgba(0,0,0,0.5); padding:10px; border-radius:6px; display:none; line-height:1.5;"></div>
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

function toggleAtcAccordion(uniqueKey) {
    const el = document.getElementById(`acc-${uniqueKey}`);
    if (!el) return;
    el.style.display = (el.style.display === "none") ? "flex" : "none";
}

// CORS UYUMLU METAR ÇEKİCİ
async function fetchRealMetar(icao) {
    const cleanIcao = (icao || "").trim().toUpperCase();
    if (cleanIcao.length !== 4) return "Invalid ICAO code.";

    try {
        const res1 = await fetch(`https://metar.vatsim.net/${cleanIcao}`);
        if (res1.ok) {
            const txt = await res1.text();
            if (txt && txt.trim().length > 6 && !txt.includes("No METAR")) {
                return txt.trim();
            }
        }
    } catch (e) {}

    try {
        const targetUrl = encodeURIComponent(`https://aviationweather.gov/api/data/metar?ids=${cleanIcao}&format=raw`);
        const res2 = await fetch(`https://api.allorigins.win/raw?url=${targetUrl}`);
        if (res2.ok) {
            const txt = await res2.text();
            if (txt && txt.trim().length > 6 && txt.includes(cleanIcao)) {
                return txt.trim();
            }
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
        if (atisData.errorCode === 0 && atisData.result) {
            atisText = atisData.result;
        }
    } catch (e) {}

    const metarText = await fetchRealMetar(icao);

    infoBox.innerHTML = `
        <div style="margin-bottom:8px;"><strong style="color:var(--neon-cyan);">IF ATIS:</strong><br>${atisText}</div>
        <div style="border-top:1px dashed rgba(255,255,255,0.2); padding-top:8px;"><strong style="color:#00FF00;">REAL METAR:</strong><br><span style="font-family:monospace;">${metarText}</span></div>
    `;
    btn.style.display = "none";
}

// --- AI PLANNER & SIMBRIEF ENTEGRASYONU ---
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
    if ((dep === "KJFK" && arr === "KLAX") || (dep === "KLAX" && arr === "KJFK")) {
        cleanRoute = "ELIOT BETTE MERIT KEPEC";
    } else if ((dep === "EGLL" && arr === "EDDF") || (dep === "EDDF" && arr === "EGLL")) {
        cleanRoute = "CLN DVR UL9 DIKAS UL607 TRACT";
    } else if ((dep === "LTFM" && arr === "EGLL") || (dep === "EGLL" && arr === "LTFM")) {
        cleanRoute = "VADEN UL610 BUDOP UL602 RKN";
    }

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
        <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(0,245,212,0.3); padding:22px; border-radius:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:15px; border-bottom:1px solid rgba(255,255,255,0.1); padding-bottom:10px; flex-wrap:wrap; gap:10px;">
                <div>
                    <span style="font-size:11px; color:var(--neon-pink); font-weight:bold; text-transform:uppercase;">AI Dispatch Result</span>
                    <h3 style="margin:5px 0 0 0; color:var(--neon-cyan); font-size:20px;">${dep} &#8594; ${arr}</h3>
                </div>
                <div style="text-align:right;">
                    <span style="font-size:11px; color:var(--text-muted);">Assigned Aircraft</span><br>
                    <strong style="color:#fff; font-size:13px;">${myAircraft} (${acIcao})</strong>
                </div>
            </div>

            <div style="margin-bottom:15px; background:rgba(0,0,0,0.4); padding:12px; border-radius:8px; border:1px solid rgba(255,255,255,0.05);">
                <span style="font-size:11px; color:var(--text-muted);">Suggested Flight Plan &amp; Waypoints</span>
                <div style="font-family:monospace; font-size:13px; color:var(--neon-cyan); margin-top:5px;">${dep} ${cleanRoute} ${arr} (FL360)</div>
            </div>

            <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:12px;">
                <div style="background:rgba(0,0,0,0.4); padding:10px; border-radius:6px; border-left:3px solid #00FF00;">
                    <span style="font-size:10px; color:var(--text-muted);">DEPARTURE METAR (${dep})</span>
                    <div style="font-family:monospace; font-size:11px; color:#ccc; margin-top:4px; word-break:break-all;">${depMetar}</div>
                </div>
                <div style="background:rgba(0,0,0,0.4); padding:10px; border-radius:6px; border-left:3px solid var(--neon-pink);">
                    <span style="font-size:10px; color:var(--text-muted);">ARRIVAL METAR (${arr})</span>
                    <div style="font-family:monospace; font-size:11px; color:#ccc; margin-top:4px; word-break:break-all;">${arrMetar}</div>
                </div>
            </div>

            <div class="planner-actions-row">
                <button class="btn-approve-sb" onclick="approveAndSendToSimbrief()">${approveBtnLabel}</button>
                <button class="btn-change-route" onclick="generateFlightBriefing()">Change Route</button>
            </div>
            ${!simbriefId ? `<div style="font-size:11px; color:var(--text-muted); margin-top:8px; text-align:center;">Tip: Enter your SimBrief ID in My Profile for direct pilot profile linking.</div>` : ""}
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
    if (p.simbriefId) {
        params.set("userid", p.simbriefId);
    }
    const sbUrl = `https://dispatch.simbrief.com/options/custom?${params.toString()}`;
    window.open(sbUrl, "_blank", "noopener,noreferrer");
}

// --- VO LEADERBOARD (ATC BONUS + HUB DOMINANCE + RIVALRY ALERT + EXPORTABLE VA CARD) ---
function renderLeaderboard(searchTerm) {
    const activeAtcAirports = new Set(
        atcData
            .filter(a => a.type !== 6 && a.airportName && a.airportName.length === 4)
            .map(a => a.airportName.toUpperCase())
    );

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

        if (activeAtcAirports.has(orig) || activeAtcAirports.has(dest)) {
            voMap[vo].atcOps++;
        }

        [orig, dest].forEach(icao => {
            if (icao && icao.length === 4 && icao !== "LOAD") {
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
    scoredVOs.forEach((entry) => {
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
            <td style="color:#00FF00;">${entry.atcOps}</td>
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
    const topPilotElem = document.getElementById("va-top-pilot");
    topPilotElem.innerText = sortedPilots.length > 0
        ? `${sortedPilots[0][0]} (${sortedPilots[0][1]} active flights)`
        : "No active flights";

    const listDiv = document.getElementById("va-pilots-list");
    if (entry.flightsList && entry.flightsList.length > 0) {
        listDiv.innerHTML = entry.flightsList.map(f => `
            <div style="background:rgba(0,0,0,0.4); padding:10px; border-radius:6px; border:1px solid rgba(255,255,255,0.08); display:flex; justify-content:space-between; align-items:center;">
                <div>
                    <strong style="color:var(--neon-cyan);">${f.callsign}</strong><br>
                    <span style="font-size:11px; color:#aaa;">${f.username || "Pilot"} • ${f.aircraftName || ""}</span>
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
    html2canvas(card, { backgroundColor: null, scale: 2 }).then(canvas => {
        const link = document.createElement("a");
        link.download = `OrbitLive_VA_${vaName}.png`;
        link.href = canvas.toDataURL("image/png");
        link.click();
    });
}

// --- SIDE PANELS & PILOT CARD ---
function openPanel(panelId) {
    document.querySelectorAll(".side-panel").forEach(p => p.classList.remove("active"));
    document.getElementById(panelId).classList.add("active");
    document.getElementById("panel-overlay").classList.add("active");
}

function closeSidePanels() {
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

    if (!f.originAirport || f.originAirport === "Loading" || f.originAirport === "N/A") {
        document.getElementById("pc-waypoints-list").innerHTML = `<li class="wp-item">Fetching flight plan...</li>`;
        fetchSingleFlightPlan(f);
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

// --- LIVE RADAR MAP ---
function showFlightOnMap() {
    if (!currentSelectedFlight) return;

    const lat = parseFloat(currentSelectedFlight.latitude);
    const lon = parseFloat(currentSelectedFlight.longitude);

    if (isNaN(lat) || isNaN(lon)) {
        alert("Flight coordinates are currently unavailable from the server.");
        return;
    }

    if (typeof L === "undefined") {
        alert("Map library could not be loaded.");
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
        <div class="plane-marker-wrap">
            <svg width="28" height="28" viewBox="0 0 24 24" style="transform: rotate(${heading}deg); filter: drop-shadow(0 0 6px rgba(0,245,212,0.85));">
                <path fill="#00F5D4" d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
            </svg>
            <div class="plane-callsign-tag">${callsign}</div>
        </div>
    `;

    const planeIcon = L.divIcon({
        className: "custom-plane-icon",
        html: planeHtml,
        iconSize: [70, 46],
        iconAnchor: [35, 14]
    });

    const popupHtml = `
        <div style="min-width:170px;">
            <div style="font-weight:900; font-size:14px; color:#00F5D4; border-bottom:1px solid rgba(255,255,255,0.12); padding-bottom:4px; margin-bottom:6px;">
                ${callsign}
            </div>
            <div><span style="color:#8B949E;">Pilot:</span> <strong>${currentSelectedFlight.username || "Unknown"}</strong></div>
            <div><span style="color:#8B949E;">Aircraft:</span> <strong>${currentSelectedFlight.aircraftName || "-"}</strong></div>
            <div><span style="color:#8B949E;">Route:</span> <strong style="color:#00F5D4;">${orig} &#8594; ${dest}</strong></div>
            <div><span style="color:#8B949E;">Altitude:</span> <strong>${Math.round(currentSelectedFlight.altitude || 0)} ft</strong></div>
            <div><span style="color:#8B949E;">Speed:</span> <strong>${Math.round(currentSelectedFlight.speed || 0)} kts</strong></div>
            <div><span style="color:#8B949E;">Heading:</span> <strong>${Math.round(heading)}°</strong></div>
            <div><span style="color:#8B949E;">Dist to Dest:</span> <strong style="color:#FF007F;">${distText}</strong></div>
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
            L.polyline(routePoints, { color: "#00F5D4", weight: 2, dashArray: "6, 6", opacity: 0.75 }).addTo(leafletMap);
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
    document.getElementById("flight-map-container").classList.add("hidden");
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
    html2canvas(card, { backgroundColor: null, scale: 2 }).then(canvas => {
        const link = document.createElement("a");
        link.download = `OrbitLive_${cs}.png`;
        link.href = canvas.toDataURL("image/png");
        link.click();
    });
}

// --- PROFILE PANEL (4.5 DK ÖNBELLEKLİ & SIMBRIEF ID) ---
function openSettingsPanel() {
    openPanel("profile-side-panel");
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
    if (sbInput) {
        localStorage.setItem("if_simbrief_id", sbInput);
    }
    if (input) {
        localStorage.setItem("if_username", input);
        openSettingsPanel();
    }
}

function updateSimbriefOnly() {
    const val = document.getElementById("profSimbriefEdit").value.trim();
    if (val) {
        localStorage.setItem("if_simbrief_id", val);
    } else {
        localStorage.removeItem("if_simbrief_id");
    }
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
    const cachedProf = getCache(cacheKey);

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
        logContainer.innerHTML = "<div style='color:#FF3366; text-align:center;'>Database connection error.</div>";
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
                <div style="color:#aaa; display:flex; justify-content:space-between;">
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

// --- AUTO PIREP ---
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
