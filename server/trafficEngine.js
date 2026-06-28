/**
 * trafficEngine.js
 * Handles traffic density computation and predictive clearance time analytics.
 * Uses Exponential Weighted Moving Average (EWMA) over rolling 5-min windows.
 */

const DENSITY = {
  GREEN: 'GREEN',
  YELLOW: 'YELLOW',
  RED: 'RED',
};

const DENSITY_WEIGHT = {
  GREEN: 1.0,
  YELLOW: 2.5,
  RED: 5.0,
};

// EWMA smoothing factor (0.3 = gives 30% weight to latest reading)
const ALPHA = 0.3;

// Speed thresholds in km/h
const SPEED_GREEN_MIN = 40;
const SPEED_YELLOW_MIN = 15;

// Store: segmentId → { density, ewmaSpeed, history: [{ts, speed}], lastSeen, nodeData }
const segments = new Map();

/**
 * Compute traffic density from GPS speed
 */
function computeDensity(speedKmh) {
  if (speedKmh >= SPEED_GREEN_MIN) return DENSITY.GREEN;
  if (speedKmh >= SPEED_YELLOW_MIN) return DENSITY.YELLOW;
  return DENSITY.RED;
}

/**
 * Ingest a new data point from an Arduino node.
 * Returns the updated segment object.
 */
function ingestNodeData(payload) {
  const { nodeId, lat, lng, speed, temp, humidity, timestamp } = payload;
  const segId = nodeId;
  const now = timestamp || Date.now();
  const speedVal = parseFloat(speed) || 0;

  let seg = segments.get(segId);

  if (!seg) {
    seg = {
      id: segId,
      lat: parseFloat(lat),
      lng: parseFloat(lng),
      ewmaSpeed: speedVal,
      density: computeDensity(speedVal),
      history: [],
      lastSeen: now,
      temp: temp !== undefined && temp !== null && !isNaN(temp) ? parseFloat(temp) : null,
      humidity: humidity !== undefined && humidity !== null && !isNaN(humidity) ? parseFloat(humidity) : null,
      congestionStartTime: speedVal < SPEED_GREEN_MIN ? now : null,
    };
  } else {
    // Update EWMA
    seg.ewmaSpeed = ALPHA * speedVal + (1 - ALPHA) * seg.ewmaSpeed;
    seg.density = computeDensity(seg.ewmaSpeed);
    seg.lat = parseFloat(lat);
    seg.lng = parseFloat(lng);
    seg.temp = temp !== undefined && temp !== null && !isNaN(temp) ? parseFloat(temp) : null;
    seg.humidity = humidity !== undefined && humidity !== null && !isNaN(humidity) ? parseFloat(humidity) : null;
    seg.lastSeen = now;

    // Track congestion start
    if (seg.density !== DENSITY.GREEN && !seg.congestionStartTime) {
      seg.congestionStartTime = now;
    } else if (seg.density === DENSITY.GREEN) {
      seg.congestionStartTime = null;
    }
  }

  // Keep only last 30 readings in history (rolling ~5 min at 10s intervals)
  seg.history.push({ ts: now, speed: speedVal });
  if (seg.history.length > 30) seg.history.shift();

  segments.set(segId, seg);
  return seg;
}

/**
 * Predict clearance time for a segment using EWMA trend analysis.
 * Returns estimated minutes until traffic clears, or null if already clear.
 */
function predictClearance(segId) {
  const seg = segments.get(segId);
  if (!seg) return null;
  if (seg.density === DENSITY.GREEN) return 0;

  const history = seg.history;
  if (history.length < 3) return null; // not enough data

  // Calculate average speed rate of change over recent history
  const recentSlice = history.slice(-10); // last 10 readings
  let totalDelta = 0;
  for (let i = 1; i < recentSlice.length; i++) {
    totalDelta += recentSlice[i].speed - recentSlice[i - 1].speed;
  }
  const avgRatePerReading = totalDelta / (recentSlice.length - 1); // km/h per reading

  // If speed is declining (worsening), give upper-bound estimate
  if (avgRatePerReading <= 0) {
    // Estimate based on congestion duration heuristic (avg ~25 min for urban congestion)
    const congestionDuration = seg.congestionStartTime
      ? (Date.now() - seg.congestionStartTime) / 60000
      : 0;
    return Math.max(5, Math.round(25 - congestionDuration * 0.5));
  }

  // Speed is recovering — extrapolate to GREEN threshold
  const speedNeeded = SPEED_GREEN_MIN - seg.ewmaSpeed;
  const readingsNeeded = speedNeeded / avgRatePerReading;
  // Assume ~10 second intervals between readings
  const minutesNeeded = (readingsNeeded * 10) / 60;

  return Math.min(60, Math.max(1, Math.round(minutesNeeded)));
}

/**
 * Get all active segments (seen in last 5 minutes)
 */
function getActiveSegments() {
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  const active = [];
  for (const [, seg] of segments) {
    if (seg.lastSeen >= fiveMinAgo) {
      active.push({
        ...seg,
        weight: DENSITY_WEIGHT[seg.density],
        clearanceMinutes: predictClearance(seg.id),
      });
    }
  }
  return active;
}

/**
 * Get density weight for routing engine
 */
function getDensityWeight(segId) {
  const seg = segments.get(segId);
  if (!seg) return 1.0;
  return DENSITY_WEIGHT[seg.density];
}

module.exports = {
  ingestNodeData,
  getActiveSegments,
  predictClearance,
  getDensityWeight,
  DENSITY,
  DENSITY_WEIGHT,
};
