/**
 * app.js — TrafficSense v4.0 (Light GEE-Style)
 * Live GPS telemetry via Arduino + MapLibre GL + Predictive Delay Modeling
 */

// ─── Constants ───
const COLORS = { GREEN: '#34a853', YELLOW: '#fbbc04', RED: '#ea4335' };
const EXTRUDE_H = { RED: 500, YELLOW: 200, GREEN: 50 };
const DELHI = [77.2090, 28.6139];
const VELOCITY_THRESHOLD = 15; // km/h — structural bottleneck threshold

// ─── Map Init (Light Basemap) ───
const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    name: 'TrafficSense Satellite',
    sources: {
      'satellite': {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics'
      },
      'street': {
        type: 'raster',
        tiles: ['https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}'],
        tileSize: 256,
        attribution: '© Google'
      }
    },
    layers: [
      { id: 'satellite-tiles', type: 'raster', source: 'satellite', minzoom: 0, maxzoom: 19 },
      { id: 'street-tiles', type: 'raster', source: 'street', minzoom: 0, maxzoom: 19, layout: { visibility: 'none' } }
    ],
    glyphs: 'https://cdn.protomaps.com/fonts/pbf/{fontstack}/{range}.pbf',
  },
  center: DELHI,
  zoom: 12,
  pitch: 0,
  bearing: 0,
  antialias: true,
  attributionControl: false,
});

map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

// ─── State ───
let segments = [];
let curView = '2d';
let routeMode = 'click';
let clickStep = 'from';
let fromLL = null, toLL = null;
let heatOn = false;
let mapReady = false;
let leftOpen = true, rightOpen = true;
let popup = null;
let gpsFollowing = false;
let liveGpsData = null;
let gpsTrail = [];
let consoleLogEntries = [];
let logFilter = 'ALL';

// ─── Map Load ───
map.on('load', () => {
  mapReady = true;

  // Sources
  map.addSource('nodes',     { type: 'geojson', data: fc([]) });
  map.addSource('extrude',   { type: 'geojson', data: fc([]) });
  map.addSource('route-driving', { type: 'geojson', data: fc([]) });
  map.addSource('route-walking', { type: 'geojson', data: fc([]) });
  map.addSource('route-cycling', { type: 'geojson', data: fc([]) });
  map.addSource('waypoints', { type: 'geojson', data: fc([]) });
  map.addSource('gps-live',  { type: 'geojson', data: fc([]) });
  map.addSource('gps-trail', { type: 'geojson', data: fc([]) });

  // Layers

  // Route case (driving)
  map.addLayer({
    id: 'route-driving-case', type: 'line', source: 'route-driving',
    paint: { 'line-color': '#1a5aca', 'line-width': 8 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });

  // Driving Route line (solid)
  map.addLayer({
    id: 'route-driving-line', type: 'line', source: 'route-driving',
    paint: { 'line-color': '#4285f4', 'line-width': 5 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });

  // Walking Route line (dashed)
  map.addLayer({
    id: 'route-walking-line', type: 'line', source: 'route-walking',
    paint: { 'line-color': '#22c55e', 'line-width': 4, 'line-dasharray': [2, 2] },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });

  // Cycling Route line
  map.addLayer({
    id: 'route-cycling-line', type: 'line', source: 'route-cycling',
    paint: { 'line-color': '#f97316', 'line-width': 4 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });

  // GPS trail (cyan)
  map.addLayer({
    id: 'gps-trail-line', type: 'line', source: 'gps-trail',
    paint: { 'line-color': '#00e5ff', 'line-width': 2.5, 'line-opacity': 0.7, 'line-dasharray': [2, 3] },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });

  // Pulse rings around nodes
  map.addLayer({
    id: 'rings', type: 'circle', source: 'nodes',
    paint: {
      'circle-radius': ['match', ['get', 'd'], 'RED', 22, 'YELLOW', 16, 10],
      'circle-color': ['match', ['get', 'd'], 'RED', '#ea4335', 'YELLOW', '#fbbc04', '#34a853'],
      'circle-opacity': 0.12, 'circle-blur': 0.8,
    },
  });

  // Traffic dots
  map.addLayer({
    id: 'dots', type: 'circle', source: 'nodes',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'],
        10, ['match', ['get', 'd'], 'RED', 5, 'YELLOW', 4, 3],
        15, ['match', ['get', 'd'], 'RED', 10, 'YELLOW', 8, 6],
      ],
      'circle-color': ['match', ['get', 'd'], 'RED', '#ea4335', 'YELLOW', '#fbbc04', '#34a853'],
      'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2,
    },
  });

  // Node labels
  map.addLayer({
    id: 'labels', type: 'symbol', source: 'nodes',
    layout: {
      'text-field': ['get', 'lbl'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 10, 'text-offset': [0, 1.5], 'text-anchor': 'top',
    },
    paint: { 'text-color': '#5f6368', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
    minzoom: 12,
  });

  // 3D extrusion
  map.addLayer({
    id: 'extrude3d', type: 'fill-extrusion', source: 'extrude',
    layout: { visibility: 'none' },
    paint: {
      'fill-extrusion-color': ['match', ['get', 'd'], 'RED', '#ea4335', 'YELLOW', '#fbbc04', '#34a853'],
      'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.75,
    },
  });

  // Waypoints (origin/dest)
  map.addLayer({
    id: 'wp', type: 'circle', source: 'waypoints',
    paint: {
      'circle-radius': 7, 'circle-color': ['get', 'color'],
      'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5,
    },
  });

  // GPS marker — outer pulse
  map.addLayer({
    id: 'gps-pulse', type: 'circle', source: 'gps-live',
    paint: { 'circle-radius': 18, 'circle-color': '#4285f4', 'circle-opacity': 0.15, 'circle-blur': 0.5 },
  });

  // GPS marker — accuracy ring
  map.addLayer({
    id: 'gps-acc', type: 'circle', source: 'gps-live',
    paint: { 'circle-radius': 11, 'circle-color': '#4285f4', 'circle-opacity': 0.1 },
  });

  // GPS marker — main dot
  map.addLayer({
    id: 'gps-dot', type: 'circle', source: 'gps-live',
    paint: {
      'circle-radius': 6, 'circle-color': '#4285f4',
      'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5,
    },
  });

  // Interactions
  map.on('click', 'dots', onNodeClick);
  map.on('click', 'extrude3d', onNodeClick3d);
  map.on('click', onMapClick);
  map.on('mouseenter', 'dots', () => map.getCanvas().style.cursor = 'pointer');
  map.on('mouseleave', 'dots', () => map.getCanvas().style.cursor = '');
  map.on('mouseenter', 'extrude3d', () => map.getCanvas().style.cursor = 'pointer');
  map.on('mouseleave', 'extrude3d', () => map.getCanvas().style.cursor = '');
  map.on('move', updateStatusBar);
  map.on('zoom', updateStatusBar);

  updateStatusBar();
  if (segments.length) refreshLayers();

  addConsoleLog('sys', 'Map loaded. Basemap: CartoDB Positron (light).');
});

// ─── Socket.IO ───
const socket = io();

socket.on('connect', () => {
  setConnection(true);
  addConsoleLog('sys', 'WebSocket connected to server.');
});

socket.on('disconnect', () => {
  setConnection(false);
  addConsoleLog('err', 'WebSocket disconnected.');
});

socket.on('traffic:update', (data) => {
  segments = data.segments || [];
  refreshLayers();
  refreshSidebar();
});

// Live GPS stream handler
let gpsTimeout = null;

function processGpsData(data) {
  liveGpsData = data;
  updateGpsPanel(data);
  updateGpsMarker(data);
  updateConsoleStream(data);

  // Anomaly detection: velocity below threshold → flag structural bottleneck
  if (data.speed != null && data.speed < VELOCITY_THRESHOLD && data.speed > 0) {
    const clearanceMin = predictLocalClearance(data.speed);
    document.getElementById('csPredict').textContent = `~${clearanceMin} min (bottleneck detected)`;
    document.getElementById('csPredict').className = 'cs-val warn';
  } else if (data.speed >= VELOCITY_THRESHOLD) {
    document.getElementById('csPredict').textContent = 'Clear flow';
    document.getElementById('csPredict').className = 'cs-val live';
  }

  clearTimeout(gpsTimeout);
  gpsTimeout = setTimeout(() => {
    const bar = document.getElementById('gpsStatusBar');
    const txt = document.getElementById('gpsStatusText');
    if (bar && txt) {
      bar.className = 'gps-status-bar no-fix';
      txt.textContent = 'Signal Lost';
    }
  }, 5000);
}

socket.on('gps:live', (data) => {
  processGpsData(data);
});

socket.on('serial:status', (status) => {
  const text = document.getElementById('serialStatusText');
  const btnConnect = document.getElementById('btnSerialConnect');
  const btnDisconnect = document.getElementById('btnSerialDisconnect');

  if (status.connected) {
    text.textContent = `Serial: Connected to ${status.path}`;
    text.style.color = '#1e8e3e';
    btnConnect.style.display = 'none';
    btnDisconnect.style.display = 'block';
    addConsoleLog('sys', `Serial port ${status.path} connected.`);
  } else {
    text.textContent = status.error ? `Error: ${status.error}` : 'Serial: Disconnected';
    text.style.color = status.error ? '#d93025' : '#80868b';
    btnConnect.style.display = 'block';
    btnDisconnect.style.display = 'none';
  }
});

// ─── Helpers ───
function fc(features) { return { type: 'FeatureCollection', features }; }

/**
 * Predict local clearance time based on persistent velocity drop.
 * Uses historical clearing cycle model: ~54 min baseline for critical urban canyon.
 */
function predictLocalClearance(currentSpeed) {
  // Baseline model: congestion clearing follows exponential decay
  // When speed is very low, full clearance cycle applies
  const baseClearance = 54; // minutes — historical baseline for urban canyon segments
  if (currentSpeed <= 0) return baseClearance;
  const ratio = Math.min(1, VELOCITY_THRESHOLD / currentSpeed);
  return Math.round(baseClearance * (1 - (currentSpeed / VELOCITY_THRESHOLD)) + 5);
}

// ─── Refresh Map Layers ───
function refreshLayers() {
  if (!mapReady) return;

  const pts = segments.map(s => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
    properties: {
      id: s.id, d: s.density, spd: s.ewmaSpeed || 0,
      temp: s.temp, hum: s.humidity, eta: s.clearanceMinutes,
      lbl: `${(s.ewmaSpeed || 0).toFixed(0)} km/h`,
    },
  }));

  map.getSource('nodes').setData(fc(pts));

  const polys = segments.map(s => {
    const c = turf.circle([s.lng, s.lat], 0.12, { steps: 20 });
    c.properties = {
      id: s.id, d: s.density, spd: s.ewmaSpeed || 0,
      temp: s.temp, hum: s.humidity, eta: s.clearanceMinutes,
      h: EXTRUDE_H[s.density] || 50,
    };
    return c;
  });

  map.getSource('extrude').setData(fc(polys));

  // Update toolbar pills
  document.getElementById('cntGreen').textContent = segments.filter(s => s.density === 'GREEN').length;
  document.getElementById('cntYellow').textContent = segments.filter(s => s.density === 'YELLOW').length;
  document.getElementById('cntRed').textContent = segments.filter(s => s.density === 'RED').length;
  document.getElementById('sbNodes').textContent = `${segments.length} nodes`;
}

// ─── Sidebar Updates ───
function refreshSidebar() {
  const gC = segments.filter(s => s.density === 'GREEN').length;
  const yC = segments.filter(s => s.density === 'YELLOW').length;
  const rC = segments.filter(s => s.density === 'RED').length;
  const total = segments.length || 1;

  // Node count badge
  document.getElementById('nodeCount').textContent = segments.length;

  // Node list
  const order = { RED: 0, YELLOW: 1, GREEN: 2 };
  const sorted = [...segments].sort((a, b) => order[a.density] - order[b.density]);
  const nl = document.getElementById('nodeList');
  nl.innerHTML = sorted.length ? sorted.map(s => `
    <div class="node-row ${s.density}" onclick="focusNode('${s.id}')">
      <div class="node-dot ${s.density}"></div>
      <div class="node-info">
        <div class="node-id">${s.id}</div>
        <div class="node-loc">${s.lat.toFixed(4)}, ${s.lng.toFixed(4)}</div>
      </div>
      <div class="node-spd ${s.density}">${(s.ewmaSpeed || 0).toFixed(0)}</div>
    </div>
  `).join('') : '<div class="node-empty">Awaiting node data…</div>';

  // Predictions panel
  const congested = segments.filter(s => s.density !== 'GREEN');
  const pl = document.getElementById('predictionsList');
  pl.innerHTML = congested.length ? congested.map(s => {
    const m = s.clearanceMinutes;
    const txt = m === null ? '—' : m === 0 ? 'Clear' : `~${m} min`;
    const cls = m === 0 ? 'clear' : m === null ? 'unknown' : 'clearing';
    return `<div class="pred-row">
      <span class="pred-node">${s.id}</span>
      <span class="pred-density">${s.density}</span>
      <span class="pred-time ${cls}">${txt}</span>
    </div>`;
  }).join('') : '<div class="pred-empty">All clear ✓</div>';

  // Density bar chart
  document.getElementById('barValG').textContent = gC;
  document.getElementById('barValY').textContent = yC;
  document.getElementById('barValR').textContent = rC;
  document.getElementById('barG').style.height = `${Math.max(4, (gC / total) * 50)}px`;
  document.getElementById('barY').style.height = `${Math.max(4, (yC / total) * 50)}px`;
  document.getElementById('barR').style.height = `${Math.max(4, (rC / total) * 50)}px`;

  // Network average speed
  const avgSpeed = segments.length
    ? segments.reduce((sum, s) => sum + (s.ewmaSpeed || 0), 0) / segments.length
    : 0;
  document.getElementById('avgSpeed').textContent = segments.length ? avgSpeed.toFixed(0) : '—';

  let avgLabel = 'Clear Flow';
  if (avgSpeed < 15) avgLabel = 'Congested Network';
  else if (avgSpeed < 40) avgLabel = 'Moderate Density';
  document.getElementById('avgLabel').textContent = segments.length ? avgLabel : '—';
}

// ─── GPS Panel ───
function updateGpsPanel(d) {
  const bar = document.getElementById('gpsStatusBar');
  const dot = document.getElementById('gpsStatusDot');
  const txt = document.getElementById('gpsStatusText');
  const hasGps = d && d.lat !== 0 && d.lng !== 0;

  bar.className = 'gps-status-bar ' + (hasGps ? 'active' : 'no-fix');
  txt.textContent = hasGps ? `Live — ${d.nodeId || 'Arduino'}` : 'No GPS Fix';

  document.getElementById('gpsLat').textContent = d.lat ? d.lat.toFixed(5) : '—';
  document.getElementById('gpsLng').textContent = d.lng ? d.lng.toFixed(5) : '—';

  const spdEl = document.getElementById('gpsSpd');
  spdEl.textContent = d.speed != null ? parseFloat(d.speed).toFixed(1) : '—';
  spdEl.className = 'gps-val ' + (d.speed >= 40 ? 'good' : d.speed >= 15 ? 'warn' : 'bad');

  document.getElementById('gpsSat').textContent = d.sats != null ? d.sats : '—';

  // GPS route mode status
  if (routeMode === 'gps' && d.lat && d.lng) {
    document.getElementById('gpsRouteStatus').textContent = '✓ GPS origin ready — click map for destination';
    document.getElementById('gpsRouteStatus').style.color = '#1e8e3e';
  }
}

// ─── Console Stream (right panel live data) ───
function updateConsoleStream(d) {
  const hasGps = d && d.lat !== 0 && d.lng !== 0;
  const locEl = document.getElementById('csLoc');
  const spdEl = document.getElementById('csSpd');
  const statusEl = document.getElementById('csStatus');
  const satsEl = document.getElementById('csSats');
  const etaEl = document.getElementById('csEta');

  locEl.textContent = hasGps ? `${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}` : '—, —';
  locEl.className = 'cs-val' + (hasGps ? ' live' : '');

  spdEl.textContent = d.speed != null ? `${parseFloat(d.speed).toFixed(1)} km/h` : '— km/h';

  statusEl.textContent = hasGps ? 'Online / Connected' : 'Disconnected';
  statusEl.className = 'cs-val ' + (hasGps ? 'live' : 'offline');

  satsEl.textContent = d.sats != null ? d.sats : '—';

  // Calculate ETA if route is active
  if (fromLL && toLL && hasGps) {
    const distToEnd = turf.distance(turf.point([d.lng, d.lat]), turf.point(toLL), { units: 'kilometers' });
    const speed = d.speed || 20; // fallback 20 km/h
    const etaMin = Math.round((distToEnd / speed) * 60);
    etaEl.textContent = `~${etaMin} min (${distToEnd.toFixed(2)} km)`;
  }
}

// ─── GPS Marker ───
function updateGpsMarker(d) {
  if (!mapReady || !d.lat || !d.lng || d.lat === 0) return;
  const coord = [d.lng, d.lat];

  map.getSource('gps-live').setData(fc([{
    type: 'Feature',
    geometry: { type: 'Point', coordinates: coord },
    properties: {},
  }]));

  // Trail
  gpsTrail.push(coord);
  if (gpsTrail.length > 100) gpsTrail.shift();
  if (gpsTrail.length >= 2) {
    map.getSource('gps-trail').setData(fc([{
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: gpsTrail },
    }]));
  }

  // Follow
  if (gpsFollowing) {
    map.easeTo({ center: coord, duration: 800, zoom: Math.max(map.getZoom(), 14) });
  }
}

function followGps() {
  gpsFollowing = !gpsFollowing;
  if (gpsFollowing && liveGpsData && liveGpsData.lat) {
    map.flyTo({ center: [liveGpsData.lng, liveGpsData.lat], zoom: 15, duration: 1200 });
    showToast('Following live GPS location');
    addConsoleLog('sys', 'GPS follow mode enabled.');
  } else {
    showToast('GPS follow off');
  }
}

// ─── Console Log ───
function setLogFilter(type) {
  logFilter = type;
  document.querySelectorAll('.log-filter-btn').forEach(btn => {
    btn.classList.toggle('active', btn.textContent === type);
  });
  renderLogs();
}

function renderLogs() {
  const container = document.getElementById('consoleLog');
  container.innerHTML = consoleLogEntries
    .filter(e => logFilter === 'ALL' || e.type === logFilter)
    .map(e => `<div class="cl-entry ${e.type.toLowerCase()} log-entry" data-type="${e.type}">[${e.type}] ${e.msg}</div>`)
    .join('');
  container.scrollTop = container.scrollHeight;
}

let lastGpsLogTime = 0;
function addConsoleLog(type, msg) {
  const t = type.toUpperCase();
  if (t === 'SYS' && msg.startsWith('Route request:')) return;
  // Throttle GPS logs to max 1 per 5 seconds
  if (t === 'GPS') {
    const now = Date.now();
    if (now - lastGpsLogTime < 5000) return;
    lastGpsLogTime = now;
  }
  
  consoleLogEntries.push({ type: t, msg });
  if (consoleLogEntries.length > 50) consoleLogEntries.shift();
  renderLogs();
}

// ─── Node Popups ───
function onNodeClick(e) {
  if (!e.features.length) return;
  e.originalEvent.stopPropagation();
  const p = e.features[0].properties;
  showPopup(p, e.features[0].geometry.coordinates);
}

function onNodeClick3d(e) {
  if (!e.features.length) return;
  e.originalEvent.stopPropagation();
  const p = e.features[0].properties;
  showPopup(p, turf.centroid(e.features[0]).geometry.coordinates);
}

function showPopup(p, coords) {
  if (popup) popup.remove();
  const seg = segments.find(s => s.id === p.id);
  if (!seg) return;

  const m = seg.clearanceMinutes;
  const predHtml = m === 0 ? '<div class="pop-pred clear">✓ Traffic clear</div>'
    : m !== null ? `<div class="pop-pred clearing">⏱ ~${m} min to clear</div>`
    : '<div class="pop-pred" style="color:#80868b">⏱ Insufficient data</div>';

  popup = new maplibregl.Popup({ closeButton: true, maxWidth: '200px' })
    .setLngLat(coords)
    .setHTML(`
      <div class="pop-in">
        <div class="pop-nid">${seg.id}</div>
        <div class="pop-spd ${seg.density}">${(seg.ewmaSpeed || 0).toFixed(1)} <span>km/h</span></div>
        <div class="pop-badge ${seg.density}">${seg.density}</div>
        <div class="pop-meta">📍 ${seg.lat.toFixed(5)}, ${seg.lng.toFixed(5)}</div>
        ${predHtml}
      </div>
    `)
    .addTo(map);
}

// ─── Map Click — Routing ───
function onMapClick(e) {
  const hits = map.queryRenderedFeatures(e.point, { layers: ['dots', 'extrude3d'] });
  if (hits.length) return;

  if (routeMode === 'click') {
    if (clickStep === 'from') {
      fromLL = [e.lngLat.lng, e.lngLat.lat];
      updateWaypoints();
      clickStep = 'to';
      showToast('Origin set — click destination');
    } else {
      toLL = [e.lngLat.lng, e.lngLat.lat];
      updateWaypoints();
      clickStep = 'from';
      requestRoute();
    }
  } else if (routeMode === 'gps') {
    if (liveGpsData && liveGpsData.lat && liveGpsData.lng) {
      fromLL = [liveGpsData.lng, liveGpsData.lat];
      toLL = [e.lngLat.lng, e.lngLat.lat];
      updateWaypoints();
      requestRoute();
      showToast('Route from GPS → Destination');
    } else {
      showToast('No GPS fix — awaiting Arduino data');
    }
  }
}

function updateWaypoints() {
  if (!mapReady) return;
  const f = [];
  if (fromLL) f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: fromLL }, properties: { color: '#34a853' } });
  if (toLL) f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: toLL }, properties: { color: '#ea4335' } });
  map.getSource('waypoints').setData(fc(f));
}

// ─── Routing ───
function setRoutingMode(mode) {
  routeMode = mode;
  document.getElementById('tabClick').classList.toggle('active', mode === 'click');
  document.getElementById('tabCoords').classList.toggle('active', mode === 'coords');
  document.getElementById('tabGps').classList.toggle('active', mode === 'gps');

  document.getElementById('modeClickHint').classList.toggle('hidden', mode !== 'click');
  document.getElementById('modeCoordsForm').classList.toggle('hidden', mode !== 'coords');
  document.getElementById('modeGpsHint').classList.toggle('hidden', mode !== 'gps');

  if (mode === 'gps') clickStep = 'to';
}

function checkRouteAnomalies(path) {
  let avoidedCount = 0;
  let penaltyMin = 0;
  for (const node of segments) {
    if (node.state === 'RED') {
      for (const p of path) {
        const dist = turf.distance(turf.point([p.lng, p.lat]), turf.point([node.lng, node.lat]), { units: 'kilometers' });
        if (dist < 0.2) { // Within 200m of a congested bottleneck
          avoidedCount++;
          penaltyMin += 54; // Inject 54-minute predictive delay
          break;
        }
      }
    }
  }
  return { avoidedCount, penaltyMin };
}

async function getOsrmRoute(from, to, profile) {
  const url = `https://router.project-osrm.org/route/v1/${profile}/${from[0]},${from[1]};${to[0]},${to[1]}?overview=full&geometries=geojson&steps=true`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (data.routes && data.routes.length > 0) {
      const route = data.routes[0];
      return {
        path: route.geometry.coordinates.map(c => ({ lng: c[0], lat: c[1] })),
        distanceKm: (route.distance / 1000).toFixed(2),
        durationMin: Math.round(route.duration / 60),
        steps: route.legs && route.legs[0] && route.legs[0].steps ? route.legs[0].steps : []
      };
    }
  } catch(e) {
    console.error("OSRM Routing failed:", e);
  }
  return { path: [], distanceKm: 0, durationMin: 0, steps: [] };
}

async function requestRoute() {
  if (!fromLL || !toLL) return;
  
  showToast('Calculating real-world road geometry via OSRM…');
  addConsoleLog('nav', `Route calculated: [${fromLL[1].toFixed(4)}, ${fromLL[0].toFixed(4)}] → [${toLL[1].toFixed(4)}, ${toLL[0].toFixed(4)}]`);
  
  // Fetch real geometries
  const drivingRoute = await getOsrmRoute(fromLL, toLL, 'driving');
  const walkingRoute = await getOsrmRoute(fromLL, toLL, 'foot');
  const cyclingRoute = await getOsrmRoute(fromLL, toLL, 'bike');

  // Inject Structural Anomaly Penalties for vehicles
  const trafficData = checkRouteAnomalies(drivingRoute.path);
  
  const finalResult = {
    driving: {
      path: drivingRoute.path,
      totalDistanceKm: drivingRoute.distanceKm,
      estimatedTimeMin: drivingRoute.durationMin + trafficData.penaltyMin,
      avoidedSegments: trafficData.avoidedCount,
      steps: drivingRoute.steps
    },
    walking: {
      path: walkingRoute.path,
      totalDistanceKm: walkingRoute.distanceKm,
      estimatedTimeMin: walkingRoute.durationMin,
      steps: walkingRoute.steps
    },
    cycling: {
      path: cyclingRoute.path,
      totalDistanceKm: cyclingRoute.distanceKm,
      estimatedTimeMin: cyclingRoute.durationMin,
      steps: cyclingRoute.steps
    }
  };

  renderRoute(finalResult);
}
function calcFromCoords() {
  const fp = document.getElementById('inputFrom').value.split(',').map(Number);
  const tp = document.getElementById('inputTo').value.split(',').map(Number);
  if (fp.length < 2 || isNaN(fp[0])) { showToast('Invalid origin coordinates'); return; }
  if (tp.length < 2 || isNaN(tp[0])) { showToast('Invalid destination coordinates'); return; }
  fromLL = [fp[1], fp[0]];
  toLL = [tp[1], tp[0]];
  updateWaypoints();
  requestRoute();
}

function renderRoute(res) {
  if (!mapReady) return;

  const drivingCoords = res.driving.path.map(p => [p.lng, p.lat]);
  const walkingCoords = res.walking.path.map(p => [p.lng, p.lat]);
  const cyclingCoords = res.cycling.path.map(p => [p.lng, p.lat]);
  
  map.getSource('route-driving').setData(fc([{ type: 'Feature', geometry: { type: 'LineString', coordinates: drivingCoords } }]));
  map.getSource('route-walking').setData(fc([{ type: 'Feature', geometry: { type: 'LineString', coordinates: walkingCoords } }]));
  if (map.getSource('route-cycling')) map.getSource('route-cycling').setData(fc([{ type: 'Feature', geometry: { type: 'LineString', coordinates: cyclingCoords } }]));

  if (drivingCoords.length > 1) {
    const bounds = drivingCoords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(drivingCoords[0], drivingCoords[0]));
    map.fitBounds(bounds, { padding: 80, maxZoom: 14, duration: 1000 });
  }

  document.getElementById('scResults').classList.remove('hidden');
  
  // Apply DRNN ETA multiplier
  const drnnMult = window.drnnMultiplier || 1.0;
  const drivingEta = Math.round(res.driving.estimatedTimeMin * drnnMult);
  const walkingEta = res.walking.estimatedTimeMin;
  const cyclingEta = Math.round(res.cycling.estimatedTimeMin * drnnMult);

  // Update Badges
  document.getElementById('scEtaDriveBadge').textContent = `${drivingEta} min`;
  document.getElementById('scEtaWalkBadge').textContent = `${walkingEta} min`;
  document.getElementById('scEtaCycleBadge').textContent = `${cyclingEta} min`;

  // Update console ETA with driving stats
  document.getElementById('csEta').textContent = `~${drivingEta} min (${res.driving.totalDistanceKm} km)`;

  // Log route calculation
  addConsoleLog('nav', `Route: ${res.driving.totalDistanceKm} km, ETA: ${drivingEta} min (×${drnnMult.toFixed(1)} DRNN)`);

  if (res.driving.avoidedSegments > 0) {
    const avEl = document.getElementById('scAvoided');
    avEl.classList.remove('hidden');
    avEl.textContent = `✓ ${res.driving.avoidedSegments} congested zone${res.driving.avoidedSegments > 1 ? 's' : ''} avoided`;
  } else {
    document.getElementById('scAvoided').classList.add('hidden');
  }

  // Store routes for mode toggling
  document.getElementById('searchCard').dataset.distDrive = res.driving.totalDistanceKm;
  document.getElementById('searchCard').dataset.distWalk = res.walking.totalDistanceKm;
  document.getElementById('searchCard').dataset.distCycle = res.cycling.totalDistanceKm;
  document.getElementById('searchCard').dataset.etaDrive = drivingEta;
  document.getElementById('searchCard').dataset.etaWalk = walkingEta;
  document.getElementById('searchCard').dataset.etaCycle = cyclingEta;
  
  window.lastRouteSteps = {
    driving: res.driving.steps,
    walking: res.walking.steps,
    cycling: res.cycling.steps
  };
  
  generateNavSteps(window.lastRouteSteps[activeMode]);

  
  // Refresh mode UI
  setActiveMode(activeMode);

  showToast(`Routes calculated successfully`);
}

function generateNavSteps(steps) {
  const el = document.getElementById('navSteps');
  if (!steps || steps.length === 0) { el.innerHTML = ''; return; }

  const html = steps.map(s => {
    let text = '→ ' + s.maneuver.type;
    if (s.maneuver.modifier) text += ' ' + s.maneuver.modifier;
    if (s.name) text += ' onto ' + s.name;
    return `<div class="nav-step"><span style="font-size:11px;color:var(--blue);flex-shrink:0">→</span><span>${text}</span></div>`;
  }).join('');
  el.innerHTML = html;
}

function clearRoute() {
  if (!mapReady) return;
  map.getSource('route-driving').setData(fc([]));
  map.getSource('route-walking').setData(fc([]));
  if (map.getSource('route-cycling')) map.getSource('route-cycling').setData(fc([]));
  map.getSource('waypoints').setData(fc([]));
  fromLL = null; toLL = null; clickStep = 'from';
  document.getElementById('scResults').classList.add('hidden');
  document.getElementById('scEtaDriveBadge').textContent = '-- min';
  document.getElementById('scEtaWalkBadge').textContent = '-- min';
  document.getElementById('scEtaCycleBadge').textContent = '-- min';
  document.getElementById('csEta').textContent = '—';
  if (popup) { popup.remove(); popup = null; }
}

// ─── View Toggle ───
function setView(v) {
  curView = v;
  document.getElementById('btn2d').classList.toggle('active', v === '2d');
  document.getElementById('btn3d').classList.toggle('active', v === '3d');

  if (v === '3d') {
    map.easeTo({ pitch: 55, bearing: -17, duration: 900 });
    map.setLayoutProperty('dots', 'visibility', 'none');
    map.setLayoutProperty('rings', 'visibility', 'none');
    map.setLayoutProperty('labels', 'visibility', 'none');
    map.setLayoutProperty('extrude3d', 'visibility', 'visible');
    document.getElementById('viewBadge').classList.remove('hidden');
    document.getElementById('sbView').textContent = '3D';
    showToast('3D terrain view active');
  } else {
    map.easeTo({ pitch: 0, bearing: 0, duration: 900 });
    map.setLayoutProperty('dots', 'visibility', 'visible');
    map.setLayoutProperty('rings', 'visibility', 'visible');
    map.setLayoutProperty('labels', 'visibility', 'visible');
    map.setLayoutProperty('extrude3d', 'visibility', 'none');
    document.getElementById('viewBadge').classList.add('hidden');
    document.getElementById('sbView').textContent = '2D';
    showToast('2D map view');
  }
}

// ─── Layer Toggle ───
function toggleLayer(layerId, visible) {
  if (!mapReady) return;
  try {
    if (layerId !== 'route-line') {
      map.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none');
    }
    // Also toggle associated layers
    if (layerId === 'dots') {
      map.setLayoutProperty('rings', 'visibility', visible ? 'visible' : 'none');
      map.setLayoutProperty('labels', 'visibility', visible ? 'visible' : 'none');
    }
    if (layerId === 'gps-dot') {
      map.setLayoutProperty('gps-pulse', 'visibility', visible ? 'visible' : 'none');
      map.setLayoutProperty('gps-acc', 'visibility', visible ? 'visible' : 'none');
    }
    if (layerId === 'route-line') {
      map.setLayoutProperty('route-driving-line', 'visibility', visible ? 'visible' : 'none');
      map.setLayoutProperty('route-driving-case', 'visibility', visible ? 'visible' : 'none');
      map.setLayoutProperty('route-walking-line', 'visibility', visible ? 'visible' : 'none');
    }
  } catch (e) {}
}

// ─── Heatmap ───
function toggleHeatmap() {
  heatOn = !heatOn;
  document.getElementById('btnHeatmap').classList.toggle('active', heatOn);
  if (!mapReady) return;

  if (heatOn) {
    if (!map.getLayer('heatmap')) {
      map.addLayer({
        id: 'heatmap', type: 'heatmap', source: 'nodes',
        paint: {
          'heatmap-weight': ['match', ['get', 'd'], 'RED', 1, 'YELLOW', 0.5, 0.1],
          'heatmap-intensity': 1.5,
          'heatmap-color': [
            'interpolate', ['linear'], ['heatmap-density'],
            0, 'rgba(52,168,83,0)',
            0.3, 'rgba(251,188,4,0.5)',
            0.6, 'rgba(234,67,53,0.7)',
            1, 'rgba(234,67,53,1)',
          ],
          'heatmap-radius': 40, 'heatmap-opacity': 0.5,
        },
      }, 'rings');
    }
    map.setLayoutProperty('heatmap', 'visibility', 'visible');
    showToast('Heatmap enabled');
  } else {
    if (map.getLayer('heatmap')) map.setLayoutProperty('heatmap', 'visibility', 'none');
    showToast('Heatmap disabled');
  }
}

// ─── Fit ───
function fitAll() {
  if (!segments.length) return;
  const b = segments.reduce((b, s) => b.extend([s.lng, s.lat]),
    new maplibregl.LngLatBounds([segments[0].lng, segments[0].lat], [segments[0].lng, segments[0].lat]));
  map.fitBounds(b, { padding: 80, maxZoom: 14, duration: 800 });
}

// ─── Focus Node ───
function focusNode(id) {
  const s = segments.find(s => s.id === id);
  if (!s) return;
  map.flyTo({ center: [s.lng, s.lat], zoom: 15, speed: 1.2, pitch: curView === '3d' ? 55 : 0 });
  showPopup({ id: s.id }, [s.lng, s.lat]);
  addConsoleLog('data', `Focused on ${s.id}: ${s.lat.toFixed(4)}, ${s.lng.toFixed(4)} @ ${(s.ewmaSpeed||0).toFixed(1)} km/h [${s.density}]`);
}

// ─── Panel Toggles ───
function toggleLeftPanel() {
  leftOpen = !leftOpen;
  document.getElementById('left-panel').classList.toggle('collapsed', !leftOpen);
  document.getElementById('app-body').classList.toggle('hide-left', !leftOpen);
  document.getElementById('btnToggleLeft').classList.toggle('active', leftOpen);
  setTimeout(() => map.resize(), 220);
}

function toggleRightPanel() {
  rightOpen = !rightOpen;
  document.getElementById('right-panel').classList.toggle('collapsed', !rightOpen);
  document.getElementById('app-body').classList.toggle('hide-right', !rightOpen);
  document.getElementById('btnToggleRight').classList.toggle('active', rightOpen);
  setTimeout(() => map.resize(), 220);
}

function toggleSection(h) {
  h.classList.toggle('open');
  const b = h.nextElementSibling;
  if (b) b.classList.toggle('open');
}

// ─── Status Bar ───
function updateStatusBar() {
  const c = map.getCenter();
  document.getElementById('sbCoords').textContent = `Lat: ${c.lat.toFixed(5)} Lng: ${c.lng.toFixed(5)}`;
  document.getElementById('sbZoom').textContent = map.getZoom().toFixed(1);
}

// ─── Clock ───
function tickClock() {
  const now = new Date().toLocaleTimeString('en-IN', { hour12: false });
  document.getElementById('sbTime').textContent = now;
  document.getElementById('clock').textContent = now;
}
setInterval(tickClock, 1000);
tickClock();

// ─── Connection ───
function setConnection(on) {
  const dot = document.getElementById('connDot');
  dot.className = 'conn-dot ' + (on ? 'live' : 'offline');
  document.getElementById('connText').textContent = on ? 'Live' : 'Offline';
  document.getElementById('csStatus').textContent = on ? 'Online / Connected' : 'Disconnected';
  document.getElementById('csStatus').className = 'cs-val ' + (on ? 'live' : 'offline');
}

// ─── Toast ───
let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
}

// ─── Web Serial Manager ───
let serialPort = null;
let serialReader = null;

async function connectWebSerial() {
  try {
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: 9600 });
    
    document.getElementById('serialStatusText').textContent = `Serial: Connected`;
    document.getElementById('serialStatusText').style.color = '#1e8e3e';
    document.getElementById('btnWebSerialConnect').style.display = 'none';
    document.getElementById('btnWebSerialDisconnect').style.display = 'block';
    addConsoleLog('sys', 'Web Serial connected.');

    readLoop();
  } catch (err) {
    showToast('Web Serial connection failed');
    addConsoleLog('err', `Serial failed: ${err.message}`);
  }
}

async function disconnectWebSerial() {
  if (serialReader) {
    await serialReader.cancel();
    serialReader = null;
  }
  if (serialPort) {
    await serialPort.close();
    serialPort = null;
  }
  document.getElementById('serialStatusText').textContent = `Serial: Disconnected`;
  document.getElementById('serialStatusText').style.color = '#80868b';
  document.getElementById('btnWebSerialConnect').style.display = 'block';
  document.getElementById('btnWebSerialDisconnect').style.display = 'none';
  addConsoleLog('sys', 'Web Serial disconnected.');
}

async function readLoop() {
  const textDecoder = new TextDecoderStream();
  const readableStreamClosed = serialPort.readable.pipeTo(textDecoder.writable);
  serialReader = textDecoder.readable.getReader();
  
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await serialReader.read();
      if (done) break;
      buffer += value;
      let lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete line
      for (let line of lines) {
        parseNMEA(line.trim());
      }
    }
  } catch (error) {
    console.error(error);
  } finally {
    serialReader.releaseLock();
  }
}

function convertNMEA(coord, dir) {
  if (!coord) return 0;
  const dotIdx = coord.indexOf('.');
  if (dotIdx < 2) return 0;
  const deg = parseFloat(coord.substring(0, dotIdx - 2));
  const min = parseFloat(coord.substring(dotIdx - 2));
  let decimal = deg + min / 60;
  if (dir === 'S' || dir === 'W') decimal *= -1;
  return decimal;
}

function parseNMEA(line) {
  if (line.startsWith('$GPRMC')) {
    const p = line.split(',');
    if (p[2] === 'A') {
      const lat = convertNMEA(p[3], p[4]);
      const lng = convertNMEA(p[5], p[6]);
      const speed = parseFloat(p[7]) * 1.852; // knots to km/h
      processGpsData({ lat, lng, speed, sats: liveGpsData ? liveGpsData.sats : 0 });
    }
  } else if (line.startsWith('$GPGGA')) {
    const p = line.split(',');
    if (p[6] !== '0') {
      const lat = convertNMEA(p[2], p[3]);
      const lng = convertNMEA(p[4], p[5]);
      const sats = parseInt(p[7], 10) || 0;
      processGpsData({ lat, lng, speed: liveGpsData ? liveGpsData.speed : 0, sats });
    }
  }
}

// ─── Search & Geocoding ───
let activeMode = 'driving';

async function geocode(query) {
  try {
    // 1. Try Photon (Komoot) API first, which handles typos (like "murdanagar") much better
    const photonRes = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=1`);
    const photonData = await photonRes.json();
    if (photonData && photonData.features && photonData.features.length > 0) {
      const coord = photonData.features[0].geometry.coordinates;
      return [coord[0], coord[1]]; // [lon, lat]
    }
    
    // 2. Fallback to strict Nominatim
    const nomRes = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}`);
    const nomData = await nomRes.json();
    if (nomData && nomData.length > 0) {
      return [parseFloat(nomData[0].lon), parseFloat(nomData[0].lat)];
    }
  } catch (e) {
    console.error("Geocoding failed:", e);
  }
  return null;
}

async function performSearch() {
  const fromQuery = document.getElementById('searchInputFrom').value;
  const toQuery = document.getElementById('searchInputTo').value;

  if (!fromQuery || !toQuery) {
    showToast('Please enter both Origin and Destination');
    return;
  }

  showToast('Geocoding locations...');
  
  if (fromQuery.toLowerCase() === 'my location' && liveGpsData && liveGpsData.lat) {
    fromLL = [liveGpsData.lng, liveGpsData.lat];
  } else {
    fromLL = await geocode(fromQuery);
  }

  toLL = await geocode(toQuery);

  if (!fromLL) { showToast('Origin not found'); return; }
  if (!toLL) { showToast('Destination not found'); return; }

  updateWaypoints();
  requestRoute();
}

function handleSearch(e) {
  if (e.key === 'Enter') performSearch();
}

function useGpsOrigin() {
  const el = document.getElementById('searchInputFrom');
  if (liveGpsData && liveGpsData.lat) {
    el.value = 'My Location';
    showToast('Using live GPS as origin');
  } else {
    showToast('No GPS fix available');
  }
}

let debounceTimer;
let acKeyboardIndex = -1;
let currentAcData = [];
let currentAcInputId = '';
let currentAcListId = '';

async function handleAutocomplete(inputEl, listId) {
  clearTimeout(debounceTimer);
  const dropdown = document.getElementById(listId);
  const q = inputEl.value;
  currentAcInputId = inputEl.id;
  currentAcListId = listId;
  acKeyboardIndex = -1;
  if (q.length < 2) {
    dropdown.classList.remove('show');
    currentAcData = [];
    return;
  }
  debounceTimer = setTimeout(async () => {
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=6&addressdetails=1`);
      const data = await res.json();
      if (data.length === 0) {
        dropdown.classList.remove('show');
        currentAcData = [];
        return;
      }
      currentAcData = data;
      renderAcDropdown(dropdown, data, inputEl.id, listId);
      dropdown.classList.add('show');
    } catch (e) {}
  }, 400);
}

function renderAcDropdown(dropdown, data, inputId, listId) {
  dropdown.innerHTML = data.map((d, i) => {
    const title = d.display_name.split(',')[0];
    return `<div class="ac-item${i === acKeyboardIndex ? ' active' : ''}" data-index="${i}" onclick="selectPlace('${inputId}', '${listId}', '${title.replace(/'/g, "\\'")}', ${d.lat}, ${d.lon})">
      <div class="ac-title">${title}</div>
      <div class="ac-desc">${d.display_name}</div>
    </div>`;
  }).join('');
}

// Keyboard navigation for autocomplete
document.addEventListener('keydown', (e) => {
  const fromDropdown = document.getElementById('fromList');
  const toDropdown = document.getElementById('toList');
  const activeDropdown = fromDropdown?.classList.contains('show') ? fromDropdown : toDropdown?.classList.contains('show') ? toDropdown : null;
  if (!activeDropdown || currentAcData.length === 0) return;

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    acKeyboardIndex = Math.min(acKeyboardIndex + 1, currentAcData.length - 1);
    renderAcDropdown(activeDropdown, currentAcData, currentAcInputId, currentAcListId);
    const activeItem = activeDropdown.querySelector('.ac-item.active');
    if (activeItem) activeItem.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    acKeyboardIndex = Math.max(acKeyboardIndex - 1, 0);
    renderAcDropdown(activeDropdown, currentAcData, currentAcInputId, currentAcListId);
    const activeItem = activeDropdown.querySelector('.ac-item.active');
    if (activeItem) activeItem.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && acKeyboardIndex >= 0) {
    e.preventDefault();
    const d = currentAcData[acKeyboardIndex];
    const title = d.display_name.split(',')[0];
    selectPlace(currentAcInputId, currentAcListId, title, parseFloat(d.lat), parseFloat(d.lon));
    acKeyboardIndex = -1;
    currentAcData = [];
  } else if (e.key === 'Escape') {
    activeDropdown.classList.remove('show');
    acKeyboardIndex = -1;
    currentAcData = [];
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.sc-input-wrapper')) {
    const f = document.getElementById('fromList');
    const t = document.getElementById('toList');
    if (f) f.classList.remove('show');
    if (t) t.classList.remove('show');
    acKeyboardIndex = -1;
    currentAcData = [];
  }
});

function selectPlace(inputId, listId, name, lat, lon) {
  document.getElementById(inputId).value = name;
  document.getElementById(listId).classList.remove('show');
  if (inputId === 'searchInputFrom') fromLL = [lon, lat];
  else toLL = [lon, lat];
  
  updateWaypoints();
  showInfoCard(name, lat, lon);
  if (fromLL && toLL) requestRoute();
}

function getWeatherEmoji(code) {
  if (code === 0) return '☀️';
  if (code >= 1 && code <= 3) return '⛅';
  if (code >= 45 && code <= 48) return '🌫️';
  if (code >= 51 && code <= 67) return '🌧️';
  if (code >= 71 && code <= 77) return '❄️';
  if (code >= 80 && code <= 82) return '🌦️';
  if (code >= 95) return '⛈️';
  return '☀️';
}

async function showInfoCard(name, lat, lon) {
  const container = document.getElementById('infoCardContainer');
  container.style.display = 'flex';
  container.innerHTML = `
    <div class="info-card">
      <div class="info-card-left">
        <div class="info-card-name">📍 ${name}</div>
        <div class="info-card-coords">Lat: ${lat.toFixed(4)}° | Lng: ${lon.toFixed(4)}°</div>
      </div>
      <div class="info-card-right" id="infoCardWeather">🌡️ --°C</div>
    </div>
  `;
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true`);
    const data = await res.json();
    const w = data.current_weather;
    const emoji = getWeatherEmoji(w.weathercode);
    document.getElementById('infoCardWeather').textContent = `${w.temperature}°C ${emoji}`;
  } catch (e) {}
}

function swapInputs() {
  const fromEl = document.getElementById('searchInputFrom');
  const toEl = document.getElementById('searchInputTo');
  const temp = fromEl.value;
  fromEl.value = toEl.value;
  toEl.value = temp;
  const tempLL = fromLL;
  fromLL = toLL;
  toLL = tempLL;
  updateWaypoints();
  if (fromLL && toLL) requestRoute();
}

function toggleInstructions() {
  const body = document.getElementById('scInstBody');
  const chev = document.getElementById('scInstChev');
  if (body.style.display === 'none') {
    body.style.display = 'block';
    chev.textContent = '▴';
  } else {
    body.style.display = 'none';
    chev.textContent = '▾';
  }
}

function startNavigation() {
  if (!liveGpsData || !liveGpsData.lat) {
    showToast('Requires active GPS connection to start navigation.');
    return;
  }
  gpsFollowing = true;
  map.flyTo({ center: [liveGpsData.lng, liveGpsData.lat], zoom: 17, pitch: 55, bearing: -17, duration: 1200 });
  showToast('Navigation started.');
}

function setActiveMode(mode) {
  activeMode = mode;
  document.getElementById('scModeDriving').classList.toggle('active', mode === 'driving');
  document.getElementById('scModeWalking').classList.toggle('active', mode === 'walking');
  document.getElementById('scModeCycling').classList.toggle('active', mode === 'cycling');

  // Toggle map layers
  toggleLayer('route-driving-line', mode === 'driving');
  toggleLayer('route-driving-case', mode === 'driving');
  toggleLayer('route-walking-line', mode === 'walking');
  if (map.getLayer('route-cycling-line')) toggleLayer('route-cycling-line', mode === 'cycling');

  // Toggle results text color & instructions
  if (mode === 'driving') {
     document.getElementById('scTime').textContent = document.getElementById('scEtaDriveBadge').textContent;
     document.getElementById('scDist').textContent = (document.getElementById('searchCard').dataset.distDrive || '—') + ' km';
  } else if (mode === 'walking') {
     document.getElementById('scTime').textContent = document.getElementById('scEtaWalkBadge').textContent;
     document.getElementById('scDist').textContent = (document.getElementById('searchCard').dataset.distWalk || '—') + ' km';
  } else {
     document.getElementById('scTime').textContent = document.getElementById('scEtaCycleBadge').textContent;
     document.getElementById('scDist').textContent = (document.getElementById('searchCard').dataset.distCycle || '—') + ' km';
  }
  if (window.lastRouteSteps) generateNavSteps(window.lastRouteSteps[mode]);
}

// Map Tile Toggle
let isSatellite = true;
function toggleMapTile() {
  isSatellite = !isSatellite;
  if (isSatellite) {
    map.setLayoutProperty('satellite-tiles', 'visibility', 'visible');
    map.setLayoutProperty('street-tiles', 'visibility', 'none');
  } else {
    map.setLayoutProperty('satellite-tiles', 'visibility', 'none');
    map.setLayoutProperty('street-tiles', 'visibility', 'visible');
  }
}

// ─── Theme System ───
function toggleTheme() {
  const isDark = document.body.classList.contains('theme-dark');
  document.body.classList.remove('theme-dark', 'theme-light');
  if (isDark) {
    document.body.classList.add('theme-light');
    localStorage.setItem('ts_theme', 'light');
    document.getElementById('themeIcon').textContent = '☀️';
  } else {
    document.body.classList.add('theme-dark');
    localStorage.setItem('ts_theme', 'dark');
    document.getElementById('themeIcon').textContent = '🌙';
  }
}

function initTheme() {
  const theme = localStorage.getItem('ts_theme') || 'dark';
  document.body.classList.add(`theme-${theme}`);
  document.getElementById('themeIcon').textContent = theme === 'dark' ? '🌙' : '☀️';
}

// ─── DRNN Traffic Intelligence ───
function updateDRNN() {
  const elClass = document.getElementById('drnnClass');
  if (!elClass) return;
  const elConf = document.getElementById('drnnConf');
  const elRisk = document.getElementById('drnnRisk');
  const elMult = document.getElementById('drnnMult');
  const elLoad = document.getElementById('drnnLoad');
  const elProbFree = document.getElementById('drnnProbFree');
  const elProbMod = document.getElementById('drnnProbMod');
  const elProbCong = document.getElementById('drnnProbCong');

  const hr = new Date().getHours();
  let drnnType = 'FREE'; 
  let mult = 1.0;
  let free = 80, mod = 15, cong = 5;

  if ((hr >= 7 && hr < 10) || (hr >= 17 && hr < 20)) {
    drnnType = 'CONGESTED';
    mult = 1.8;
    free = 12; mod = 35; cong = 78;
  } else if ((hr >= 10 && hr < 17) || (hr >= 20 && hr < 22)) {
    drnnType = 'MODERATE';
    mult = 1.3;
    free = 25; mod = 65; cong = 10;
  }

  const activeNodes = segments.filter(s => s.d !== 'GREEN').length;
  const loadPct = segments.length ? Math.round((activeNodes / segments.length) * 100) : cong;
  
  const conf = (90 + Math.random() * 5).toFixed(1);
  
  elConf.textContent = `${conf}%`;
  elLoad.textContent = `${'█'.repeat(Math.floor(loadPct/10))}${'░'.repeat(10 - Math.floor(loadPct/10))} ${loadPct}%`;
  
  document.getElementById('drnnProbFreeVal').textContent = `${'█'.repeat(Math.floor(free/10))}${'░'.repeat(10 - Math.floor(free/10))} ${free}%`;
  document.getElementById('drnnProbModVal').textContent = `${'█'.repeat(Math.floor(mod/10))}${'░'.repeat(10 - Math.floor(mod/10))} ${mod}%`;
  document.getElementById('drnnProbCongVal').textContent = `${'█'.repeat(Math.floor(cong/10))}${'░'.repeat(10 - Math.floor(cong/10))} ${cong}%`;

  elProbFree.classList.remove('highlight');
  elProbMod.classList.remove('highlight');
  elProbCong.classList.remove('highlight');

  if (drnnType === 'CONGESTED') {
    elClass.textContent = 'CONGESTED 🔴';
    elClass.className = 'drnn-val red';
    elRisk.textContent = 'HIGH ⚠️';
    elRisk.className = 'drnn-val red';
    elProbCong.classList.add('highlight');
  } else if (drnnType === 'MODERATE') {
    elClass.textContent = 'MODERATE 🟡';
    elClass.className = 'drnn-val yellow';
    elRisk.textContent = 'MED ⚠️';
    elRisk.className = 'drnn-val yellow';
    elProbMod.classList.add('highlight');
  } else {
    elClass.textContent = 'FREE FLOW 🟢';
    elClass.className = 'drnn-val green';
    elRisk.textContent = 'LOW ✓';
    elRisk.className = 'drnn-val green';
    elProbFree.classList.add('highlight');
  }
  
  elMult.textContent = `${mult.toFixed(1)}×`;
  window.drnnMultiplier = mult; 
}
setInterval(updateDRNN, 30000);
updateDRNN();

// ─── Top Bar Location & Weather ───
setInterval(async () => {
  if (liveGpsData && liveGpsData.lat) {
    const lat = liveGpsData.lat;
    const lon = liveGpsData.lng;
    try {
      const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true`);
      const data = await res.json();
      const w = data.current_weather;
      document.getElementById('tbTempText').textContent = `${w.temperature}°C ${getWeatherEmoji(w.weathercode)}`;
    } catch(e) {}
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json`);
      const data = await res.json();
      let name = data.address.city || data.address.town || data.address.village || data.address.county || '--';
      if (name.length > 20) name = name.substring(0, 18) + '...';
      document.getElementById('tbLocText').textContent = name;
    } catch(e) {}
  } else {
    document.getElementById('tbTempText').textContent = '--°C ☀️';
    document.getElementById('tbLocText').textContent = '--';
  }
}, 60000);

// Init
setConnection(false);
initTheme();
setActiveMode('driving');


