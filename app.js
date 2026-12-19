const API_URL = "https://orbtlive.vercel.app/api/flights";
const CACHE_TTL_MS = 4.5 * 60 * 1000; // 4.5 dakika önbellek süresi
const CACHE_KEYS = {
    MAIN: "orbitlive_cache_main_v1",
    ROUTES: "orbitlive_cache_routes_v1",
    PROFILE_PREFIX: "orbitlive_cache_prof_"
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
    if (!timerEl) return;
    const cached = getCache(CACHE_KEYS.MAIN);
    if (!cached) {
        timerEl.innerText = "(Syncing...)";
        return;
    }
    const remainingSec = Math.max(0, Math.ceil((CACHE_TTL_MS - (Date.now() - cached.timestamp)) / 1000));
    const min = Math.floor(remainingSec / 60);
    const sec = remainingSec % 60;
    timerEl.innerText = `• Cache ${min}:${sec < 10 ? "0" : ""}${sec}`;
}

setInterval(updateCacheTimerUI, 1000);

function manualRefreshData() {
    localStorage.removeItem(CACHE_KEYS.MAIN);
    fetchFlightData(true);
}

// --- ANA VERİ ÇEKİCİ (4.5 DK ÖNBELLEKLİ) ---
async function fetchFlightData(forceRefresh = false) {
    if (!forceRefresh) {
        const cached = getCache(CACHE_KEYS.MAIN);
        if (cached && cached.data) {
            applyFlightPayload(cached.data, false);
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

    // Daha önce önbelleğe alınmış rota eşleşmelerini uygula
    const routeCache = getCache(CACHE_KEYS.ROUTES);
    const savedRoutes = (routeCache && routeCache.data) ? routeCache.data : {};

    flightsData.forEach(f => {
        if (savedRoutes[f.flightId]) {
            f.originAirport = savedRoutes[f.flightId].origin;
            f.destinationAirport = savedRoutes[f.flightId].dest;
            if (savedRoutes[f.flightId].waypoints) {
                f.waypoints = savedRoutes[f.flightId].waypoints;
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
            .slice(0, 35);

        if (missingRoutes.length === 0) return;

        const payload = missingRoutes.map(f => ({ sessionId: f.sessionId, flightId: f.flightId }));

        const res = await fetch(`${API_URL}?action=batch_routes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (!res.ok) return;
        const updates = await res.json();

        if (Array.isArray(updates)) {
            updates.forEach(u => {
                const origin = u.origin || "Unknown";
                const dest = u.dest || "Unknown";
                savedRoutes[u.flightId] = { origin, dest, waypoints: u.waypoints || [] };

                const flt = flightsData.find(f => f.flightId === u.flightId);
                if (flt) {
                    flt.originAirport = origin;
                    flt.destinationAirport = dest;
                    if (u.waypoints) flt.waypoints = u.waypoints;
                }
            });
            setCache(CACHE_KEYS.ROUTES, savedRoutes);
            updateTrendingWidget();
        }
    } catch (e) {
        console.error("Route scan failed:", e);
    } finally {
        routeScannerRunning = false;
    }
}

fetchFlightData(false);
// Önbellek süresi dolduğunda otomatik yenileme kontrolü (her 30 sn'de süre dolmuş mu diye bakar, dolmadıysa istek atmaz)
setInterval(() => fetchFlightData(false), 30000);

function updateAtcBadges() {
    const exp = atcData.filter(a => (a.serverName || "").toLowerCase().includes("expert")).length;
    const trn = atcData.filter(a => (a.serverName || "").toLowerCase().includes("training")).length;
    document.getElementById("badge-expert").innerText = `${exp} ATC`;
    document.getElementById("badge-training").innerText = `${trn} ATC`;
}

function switchTab(tabId, btnEl) {
    activeTab = tabId;
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");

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

    const topAirports = Object.entries(airportTraffic)
        .map(([icao, stats]) => ({ icao, dep: stats.dep, arr: stats.arr, total: stats.dep + stats.arr }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 5);

    const acEl = document.getElementById("trend-aircraft");
    acEl.innerHTML = topAc.length > 0
        ? topAc.map(item => `<li><span>${item[0]}</span><span class="val">${item[1]}</span></li>`).join("")
        : `<li><span class="muted">No active aircraft</span></li>`;

    const aptEl = document.getElementById("trend-airports");
    aptEl.innerHTML = topAirports.length > 0
        ? topAirports.map(a => `
            <li>
                <strong>${a.icao}</strong>
                <span class="apt-stats">
                    <span class="dep-tag">${a.dep} DEP</span>
                    <span class="arr-tag">${a.arr} ARR</span>
                </span>
            </li>
        `).join("")
        : `<li><span class="muted">Scanning airport traffic...</span></li>`;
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

// --- ATC DIRECTORY (SUNUCU BAZLI BENZERSİZ ID İLE) ---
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

async function loadAtisMetar(sessionId, icao, uniqueKey) {
    const btn = document.getElementById(`btn-atis-${uniqueKey}`);
    const infoBox = document.getElementById(`info-${uniqueKey}`);
    if (!btn || !infoBox) return;

    btn.innerText = "Fetching Data...";
    infoBox.style.display = "block";
    infoBox.innerHTML = "Connecting...";

    let atisText = "No Active ATIS on this server.";
    try {
        const atisRes = await fetch(`${API_URL}?action=atis&sessionId=${sessionId}&icao=${icao}`);
        const atisData = await atisRes.json();
        if (atisData.errorCode === 0 && atisData.result) {
            atisText = atisData.result;
        }
    } catch (e) {}

    let metarText = "METAR data unavailable.";
    try {
        const metarRes = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`);
        const metarData = await metarRes.json();
        if (Array.isArray(metarData) && metarData.length > 0 && metarData[0].rawOb) {
            metarText = metarData[0].rawOb;
        }
    } catch (e) {}

    if (metarText === "METAR data unavailable.") {
        try {
            const metarRes2 = await fetch(`https://tgftp.nws.noaa.gov/data/observations/metar/stations/${icao}.TXT`);
            if (metarRes2.ok) {
                const raw = await metarRes2.text();
                if (raw && raw.trim().length > 5) metarText = raw.trim();
            }
        } catch (e) {}
    }

    infoBox.innerHTML = `
        <div style="margin-bottom:8px;"><strong style="color:var(--neon-cyan);">IF ATIS:</strong><br>${atisText}</div>
        <div style="border-top:1px dashed rgba(255,255,255,0.2); padding-top:8px;"><strong style="color:#00FF00;">REAL METAR:</strong><br>${metarText}</div>
    `;
    btn.style.display = "none";
}

// --- AI PLANNER ---
async function generateFlightBriefing() {
    const resultsDiv = document.getElementById("planner-results");
    resultsDiv.innerHTML = `<div style="text-align:center; padding:20px; color:var(--neon-cyan);">AI Dispatcher is analyzing active ATC networks and live weather...</div>`;

    let activeAirports = [...new Set(atcData.filter(a => a.type !== 6 && a.airportName && a.airportName.length === 4).map(a => a.airportName))];
    if (activeAirports.length < 2) {
        activeAirports = ["KJFK", "KLAX", "EGLL", "OMDB", "EDDF", "RJTT", "LFPG", "KORD"];
    }

    activeAirports.sort(() => 0.5 - Math.random());
    let dep = activeAirports[0];
    let arr = activeAirports[1];

    let myUsername = localStorage.getItem("if_username");
    let myAircraft = "Boeing 777-300ER";

    if (myUsername) {
        const foundFlight = flightsData.find(f => f.username && f.username.toLowerCase() === myUsername.toLowerCase());
        if (foundFlight && foundFlight.aircraftName) myAircraft = foundFlight.aircraftName;
    }

    let depMetar = "METAR unavailable";
    let arrMetar = "METAR unavailable";
    try {
        const res = await fetch(`https://aviationweather.gov/api/data/metar?ids=${dep},${arr}&format=json`);
        const data = await res.json();
        if (Array.isArray(data)) {
            data.forEach(m => {
                if (m.icaoId === dep) depMetar = m.rawOb;
                if (m.icaoId === arr) arrMetar = m.rawOb;
            });
        }
    } catch (e) {}

    let routeDesc = `Direct DCT over navigational waypoints with optimal FL360 cruising altitude.`;
    if (dep === "KJFK" || arr === "KJFK") {
        routeDesc = `RTE: KJFK ELIOT BETTE MERIT KEPEC KLAX`;
    } else if (dep === "EGLL" || arr === "EGLL") {
        routeDesc = `RTE: EGLL CLN DVR UL9 DIKAS UL607 TRACT EDDF`;
    }

    resultsDiv.innerHTML = `
        <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(0,245,212,0.3); padding:22px; border-radius:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:15px; border-bottom:1px solid rgba(255,255,255,0.1); padding-bottom:10px;">
                <div>
                    <span style="font-size:11px; color:var(--neon-pink); font-weight:bold; text-transform:uppercase;">AI Dispatch Result</span>
                    <h3 style="margin:5px 0 0 0; color:var(--neon-cyan); font-size:20px;">${dep} &#8594; ${arr}</h3>
                </div>
                <div style="text-align:right;">
                    <span style="font-size:11px; color:var(--text-muted);">Assigned Aircraft</span><br>
                    <strong style="color:#fff; font-size:13px;">${myAircraft}</strong>
                </div>
            </div>

            <div style="margin-bottom:15px; background:rgba(0,0,0,0.4); padding:12px; border-radius:8px; border:1px solid rgba(255,255,255,0.05);">
                <span style="font-size:11px; color:var(--text-muted);">Suggested Flight Plan &amp; Waypoints</span>
                <div style="font-family:monospace; font-size:13px; color:var(--neon-cyan); margin-top:5px;">${routeDesc}</div>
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
        </div>
    `;
}

// --- LEADERBOARD ---
function renderLeaderboard(searchTerm) {
    const voMap = {};
    flightsData.forEach(flight => {
        const vo = flight.virtualOrganization;
        if (vo && vo.trim() !== "" && vo.toLowerCase() !== "unknown") {
            if (!voMap[vo]) voMap[vo] = { count: 0, pilots: new Set(), flightsList: [] };
            voMap[vo].count++;
            voMap[vo].pilots.add(flight.userId || flight.username || flight.callsign);
            voMap[vo].flightsList.push(flight);
        }
    });

    let scoredVOs = Object.entries(voMap).map(([vo, stats]) => ({
        name: vo,
        flights: stats.count,
        pilots: stats.pilots.size,
        score: (stats.count * 2) + (stats.pilots.size * 3),
        flightsList: stats.flightsList
    }));

    if (searchTerm) scoredVOs = scoredVOs.filter(vo => vo.name.toLowerCase().includes(searchTerm));
    scoredVOs.sort((a, b) => b.score - a.score);

    const tbody = document.getElementById("vo-tbody");
    if (!tbody) return;
    if (scoredVOs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">No Virtual Organizations found.</td></tr>`;
        return;
    }

    const fragment = document.createDocumentFragment();
    scoredVOs.forEach((entry, index) => {
        let rankStr = `${index + 1}.`;
        if (index === 0) rankStr = `<span class="medal-1">1st</span>`;
        if (index === 1) rankStr = `<span class="medal-2">2nd</span>`;
        if (index === 2) rankStr = `<span class="medal-3">3rd</span>`;

        const tr = document.createElement("tr");
        tr.onclick = () => openVADetails(entry);
        tr.innerHTML = `
            <td style="font-weight:bold;">${rankStr}</td>
            <td style="color:var(--neon-cyan); font-weight:bold;">${entry.name} &#9662;</td>
            <td>${entry.flights}</td>
            <td>${entry.pilots}</td>
            <td style="color:var(--neon-pink); font-weight:bold; font-size:15px;">${entry.score} Pts</td>
        `;
        fragment.appendChild(tr);
    });
    tbody.innerHTML = "";
    tbody.appendChild(fragment);
}

function openVADetails(entry) {
    document.getElementById("va-panel-title").innerText = entry.name;
    document.getElementById("va-stat-flights").innerText = entry.flights;
    document.getElementById("va-stat-pilots").innerText = entry.pilots;
    document.getElementById("va-stat-score").innerText = `${entry.score} Pts`;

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

    document.getElementById("pc-origin").innerText = f.originAirport || "N/A";
    document.getElementById("pc-dest").innerText = f.destinationAirport || "N/A";

    // Waypoints listesini doldur
    const wpList = document.getElementById("pc-waypoints-list");
    if (Array.isArray(f.waypoints) && f.waypoints.length > 0) {
        wpList.innerHTML = f.waypoints.map(wp => `<li class="wp-item">${typeof wp === "string" ? wp : (wp.name || wp.ident || "WPT")}</li>`).join("");
    } else {
        wpList.innerHTML = `<li class="wp-item">No waypoints reported</li>`;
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

// --- LIVE RADAR MAP (HATA GİDERİLMİŞ & SVG UÇAK İKONLU) ---
function showFlightOnMap() {
    if (!currentSelectedFlight) return;

    const lat = parseFloat(currentSelectedFlight.latitude);
    const lon = parseFloat(currentSelectedFlight.longitude);

    if (isNaN(lat) || isNaN(lon)) {
        alert("Flight coordinates are currently unavailable from the server.");
        return;
    }

    if (typeof L === "undefined") {
        alert("Map library could not be loaded. Check your internet connection.");
        return;
    }

    const mapContainer = document.getElementById("flight-map-container");
    const mapTitle = document.getElementById("map-modal-title");
    if (mapTitle) {
        mapTitle.innerText = `Flight Radar — ${currentSelectedFlight.callsign || "Aircraft"} (${currentSelectedFlight.originAirport || "N/A"} to ${currentSelectedFlight.destinationAirport || "N/A"})`;
    }

    mapContainer.classList.remove("hidden");

    if (!leafletMap) {
        leafletMap = L.map("flight-map").setView([lat, lon], 6);
        L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
            attribution: "&copy; OpenStreetMap",
            subdomains: "abcd",
            maxZoom: 19
        }).addTo(leafletMap);
    } else {
        leafletMap.setView([lat, lon], 6);
    }

    const heading = Number(currentSelectedFlight.heading || 0);
    const planeSvg = `
        <svg width="28" height="28" viewBox="0 0 24 24" style="transform: rotate(${heading}deg); filter: drop-shadow(0 0 6px rgba(0,245,212,0.8));">
            <path fill="#00F5D4" d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
        </svg>
    `;

    const planeIcon = L.divIcon({
        className: "custom-plane-icon",
        html: planeSvg,
        iconSize: [28, 28],
        iconAnchor: [14, 14]
    });

    leafletMap.eachLayer((layer) => {
        if (layer instanceof L.Marker) {
            leafletMap.removeLayer(layer);
        }
    });

    L.marker([lat, lon], { icon: planeIcon })
        .addTo(leafletMap)
        .bindPopup(`<b>${currentSelectedFlight.callsign}</b><br>Alt: ${Math.round(currentSelectedFlight.altitude || 0)} ft<br>Spd: ${Math.round(currentSelectedFlight.speed || 0)} kts`)
        .openPopup();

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

// --- PROFILE PANEL (4.5 DK ÖNBELLEKLİ) ---
function openSettingsPanel() {
    openPanel("profile-side-panel");
    const savedUser = localStorage.getItem("if_username");
    if (savedUser) {
        document.getElementById("settings-view").classList.add("hidden");
        document.getElementById("profile-view").classList.remove("hidden");
        fetchProfileStats(savedUser);
    } else {
        document.getElementById("settings-view").classList.remove("hidden");
        document.getElementById("profile-view").classList.add("hidden");
    }
}

function openProfilePanel() { openSettingsPanel(); }

function saveProfileSettings() {
    const input = document.getElementById("ifUsernameInput").value.trim();
    if (input) {
        localStorage.setItem("if_username", input);
        openSettingsPanel();
    }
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
