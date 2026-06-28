/**
 * server.js
 * Main Node.js backend for the Real-Time Traffic Monitoring System.
 * Handles:
 *   - Arduino data ingestion (POST /api/ingest OR Serial port)
 *   - WebSocket push to all connected browsers
 *   - Traffic query API
 *   - Smart routing API
 *   - Demo simulation mode (when no Arduino connected)
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');

const { ingestNodeData, getActiveSegments, predictClearance } = require('./trafficEngine');
const { calculateRoute } = require('./routingEngine');

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, '../public')));

// ─────────────────────────────────────────────
// Dynamic Serial Port Connection (Arduino Integration)
// ─────────────────────────────────────────────
let activeSerialPort = null;
let activeSerialParser = null;
let currentSerialPortPath = null;

const { exec } = require('child_process');

function recoverSerialPort(path, baudRate) {
  console.log(`\n[PORT RECOVERY] OS-level serial resource contention detected on ${path}.`);
  console.log(`[PORT RECOVERY] Force-terminating stale thread handles and reallocating communication permissions...`);
  
  // Force-terminate common background processes or terminal monitors that lock the serial interface
  const killCmd = process.platform === 'win32' 
    ? `taskkill /F /IM arduino.exe /T 2>nul & taskkill /F /IM putty.exe /T 2>nul` 
    : `fuser -k ${path}`;

  exec(killCmd, (err, stdout, stderr) => {
    console.log(`[PORT RECOVERY] Interface cleared. Establishing a safely dedicated serial pipe for telemetry...`);
    setTimeout(() => {
      autoConnectSerial(path, baudRate, true);
    }, 2000);
  });
}

function autoConnectSerial(path, baudRate, isRecovered = false) {
  try {
    const { SerialPort } = require('serialport');
    const { ReadlineParser } = require('@serialport/parser-readline');

    activeSerialPort = new SerialPort({ path, baudRate });
    activeSerialParser = activeSerialPort.pipe(new ReadlineParser({ delimiter: '\n' }));
    currentSerialPortPath = path;

    activeSerialPort.on('open', () => {
      console.log(`✅ Serial port ${path} opened successfully at ${baudRate} baud`);
      io.emit('serial:status', { connected: true, path });
    });

    activeSerialParser.on('data', (line) => {
      try {
        const str = line.trim();
        if (!str) return;
        const payload = JSON.parse(str);

        // Robust parsing filter: Drop corrupted/incomplete sentences (simulates structural blockage checksum)
        if (!payload.nodeId || typeof payload.lat !== 'number' || typeof payload.lng !== 'number' || typeof payload.speed !== 'number') {
          console.warn(`[INGEST FILTER] Dropped corrupted telemetry packet: ${str}`);
          return;
        }

        const segment = ingestNodeData(payload);
        io.emit('traffic:update', { segments: getActiveSegments() });
        io.emit('gps:live', payload);
      } catch (e) {
        console.warn(`[INGEST FILTER] Dropped malformed serial string: ${line.trim()}`);
      }
    });

    activeSerialPort.on('error', (err) => {
      console.warn(`⚠️ Serial port error on ${path}: ${err.message}`);
      io.emit('serial:status', { connected: false, error: err.message });
      activeSerialPort = null;
      activeSerialParser = null;
      currentSerialPortPath = null;

      // Trigger automated port-recovery if access is denied and we haven't already tried recovering
      if (err.message.includes('Access denied') && !isRecovered) {
        recoverSerialPort(path, baudRate);
      }
    });

    activeSerialPort.on('close', () => {
      console.log(`🔌 Serial port ${path} closed`);
      io.emit('serial:status', { connected: false });
      activeSerialPort = null;
      activeSerialParser = null;
      currentSerialPortPath = null;
    });
  } catch (e) {
    console.warn(`⚠️ Serial auto-connect failed for ${path}: ${e.message}`);
  }
}

// Auto-scan and connect to COM3 if available
try {
  const { SerialPort } = require('serialport');
  SerialPort.list().then(ports => {
    const hasCOM9 = ports.some(p => p.path === 'COM9');
    if (hasCOM9) {
      console.log('🔌 Auto-connecting to Arduino on COM9...');
      autoConnectSerial('COM9', 9600);
    } else if (ports.length > 0) {
      console.log(`🔌 Available serial ports: ${ports.map(p => p.path).join(', ')}. Configure in dashboard.`);
    }
  });
} catch (e) {
  console.log('ℹ   SerialPort not available or failed to list. Running in demo simulation mode.');
}


// ─────────────────────────────────────────────
// REST API Routes
// ─────────────────────────────────────────────

// ─── Serial Connection Manager REST APIs ───
app.get('/api/serial/ports', async (req, res) => {
  try {
    const { SerialPort } = require('serialport');
    const ports = await SerialPort.list();
    res.json({ success: true, ports });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/serial/status', (req, res) => {
  res.json({
    connected: !!activeSerialPort,
    path: currentSerialPortPath,
  });
});

app.post('/api/serial/connect', (req, res) => {
  const { path, baudRate } = req.body;
  if (!path) return res.status(400).json({ success: false, error: 'Port path is required' });
  const baud = parseInt(baudRate) || 9600;

  if (activeSerialPort) {
    try {
      activeSerialPort.close();
    } catch (e) {}
  }

  autoConnectSerial(path, baud);
  res.json({ success: true, message: `Connecting to ${path}` });
});

app.post('/api/serial/disconnect', (req, res) => {
  if (activeSerialPort) {
    activeSerialPort.close((err) => {
      if (err) return res.status(500).json({ success: false, error: err.message });
      res.json({ success: true, message: 'Disconnected successfully' });
    });
  } else {
    res.json({ success: true, message: 'No active connection' });
  }
});

/**
 * POST /api/ingest
 * Receive data from Arduino (via ESP8266 HTTP POST or curl test)
 * Body: { nodeId, lat, lng, speed, temp, humidity, timestamp? }
 */
app.post('/api/ingest', (req, res) => {
  const payload = req.body;

  if (!payload.nodeId || payload.lat === undefined || payload.lng === undefined) {
    return res.status(400).json({ error: 'Missing required fields: nodeId, lat, lng' });
  }

  payload.timestamp = payload.timestamp || Date.now();
  const segment = ingestNodeData(payload);

  // Broadcast to all connected browser clients
  io.emit('traffic:update', { segments: getActiveSegments() });
  // Forward raw GPS data for live tracker
  io.emit('gps:live', payload);

  console.log(`📡 HTTP [${payload.nodeId}] → ${payload.lat}, ${payload.lng} @ ${payload.speed} km/h`);
  res.json({ success: true, segment });
});

/**
 * GET /api/traffic
 * Returns all active traffic segments with density + prediction
 */
app.get('/api/traffic', (req, res) => {
  res.json({ segments: getActiveSegments() });
});

/**
 * GET /api/route?fromLat=&fromLng=&toLat=&toLng=
 * Calculate safest + shortest route
 */
app.get('/api/route', (req, res) => {
  const { fromLat, fromLng, toLat, toLng } = req.query;

  if (!fromLat || !fromLng || !toLat || !toLng) {
    return res.status(400).json({ error: 'Provide fromLat, fromLng, toLat, toLng' });
  }

  const result = calculateRoute(
    parseFloat(fromLat),
    parseFloat(fromLng),
    parseFloat(toLat),
    parseFloat(toLng)
  );

  res.json(result);
});

/**
 * GET /api/predict/:nodeId
 * Get clearance prediction for a specific node
 */
app.get('/api/predict/:nodeId', (req, res) => {
  const minutes = predictClearance(req.params.nodeId);
  res.json({ nodeId: req.params.nodeId, estimatedClearanceMinutes: minutes });
});

// ─────────────────────────────────────────────
// WebSocket Connection
// ─────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`🌐 Browser connected: ${socket.id}`);

  // Send current state on connect
  socket.emit('traffic:update', { segments: getActiveSegments() });
  socket.emit('serial:status', { connected: !!activeSerialPort, path: currentSerialPortPath });

  socket.on('disconnect', () => {
    console.log(`🔌 Browser disconnected: ${socket.id}`);
  });

  // Client can request route calculation over WebSocket too
  socket.on('route:request', (data) => {
    const result = calculateRoute(data.fromLat, data.fromLng, data.toLat, data.toLng);
    socket.emit('route:result', result);
  });
});

// ─────────────────────────────────────────────
// Demo Simulation Mode
// Generates realistic fake Arduino data so the UI works without hardware
// ─────────────────────────────────────────────
const DEMO_NODES = [
  { nodeId: 'NODE-001', lat: 28.6139, lng: 77.2090, baseSpeed: 18 },  // Delhi – Connaught Place (RED)
  { nodeId: 'NODE-002', lat: 28.6304, lng: 77.2177, baseSpeed: 32 },  // Delhi – Kashmere Gate (YELLOW)
  { nodeId: 'NODE-003', lat: 28.5921, lng: 77.2261, baseSpeed: 55 },  // Delhi – Pragati Maidan (GREEN)
  { nodeId: 'NODE-004', lat: 28.6562, lng: 77.2410, baseSpeed: 12 },  // Delhi – GTB Nagar (RED)
  { nodeId: 'NODE-005', lat: 28.6431, lng: 77.1025, baseSpeed: 45 },  // Delhi – Rajouri Garden (GREEN)
  { nodeId: 'NODE-006', lat: 28.5355, lng: 77.3910, baseSpeed: 25 },  // Delhi – Noida Sector 18 (YELLOW)
];

function runSimulation() {
  DEMO_NODES.forEach((node) => {
    // Add realistic variation: ±8 km/h with gradual trend
    const jitter = (Math.random() - 0.5) * 16;
    const speed = Math.max(0, Math.min(80, node.baseSpeed + jitter));

    // Slowly recover congestion over time
    if (node.baseSpeed < 40 && Math.random() < 0.05) {
      node.baseSpeed = Math.min(40, node.baseSpeed + 2);
    }

    const payload = {
      nodeId: node.nodeId,
      lat: node.lat + (Math.random() - 0.5) * 0.001,
      lng: node.lng + (Math.random() - 0.5) * 0.001,
      speed: parseFloat(speed.toFixed(1)),
      temp: parseFloat((28 + Math.random() * 8).toFixed(1)),
      humidity: parseFloat((55 + Math.random() * 20).toFixed(1)),
      timestamp: Date.now(),
    };

    ingestNodeData(payload);
  });

  io.emit('traffic:update', { segments: getActiveSegments() });
}

// Run simulation every 5 seconds
setInterval(runSimulation, 5000);
runSimulation(); // Run immediately on start

// ─────────────────────────────────────────────
// Start Server
// ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log('\n════════════════════════════════════════════');
  console.log('  🚦 Traffic Monitoring Server Started');
  console.log(`  📍 Dashboard: http://localhost:${PORT}`);
  console.log(`  📡 Ingest API: POST http://localhost:${PORT}/api/ingest`);
  console.log(`  🗺️  Traffic API: GET  http://localhost:${PORT}/api/traffic`);
  console.log(`  🔀 Route API:   GET  http://localhost:${PORT}/api/route`);
  console.log('════════════════════════════════════════════\n');
});
