/**
 * routingEngine.js
 * Implements a modified A* (A-Star) routing algorithm on a dynamic graph
 * built from active GPS node positions. Edge weights factor in traffic density.
 *
 * Safety metric: RED segments get 5x penalty, YELLOW get 2.5x, GREEN get 1x.
 * This naturally avoids congested routes even if they are geographically shorter.
 */

const { getDensityWeight, getActiveSegments } = require('./trafficEngine');

/**
 * Haversine formula — distance in km between two lat/lng points
 */
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Build a graph from active traffic segments + synthetic intermediate waypoints.
 * Nodes: segment GPS positions + user's from/to points
 * Edges: connect nodes within 2km radius
 */
function buildGraph(fromLat, fromLng, toLat, toLng, mode = 'driving') {
  const segments = getActiveSegments();

  const nodes = [
    { id: '__from__', lat: fromLat, lng: fromLng, segId: null },
    { id: '__to__', lat: toLat, lng: toLng, segId: null },
    ...segments.map((s) => ({
      id: s.id,
      lat: s.lat,
      lng: s.lng,
      segId: s.id,
    })),
  ];

  // Build adjacency list
  const graph = {};
  nodes.forEach((n) => (graph[n.id] = []));

  const MAX_EDGE_KM = 2.0; // connect nodes within 2 km

  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const dist = haversine(a.lat, a.lng, b.lat, b.lng);

      if (dist <= MAX_EDGE_KM) {
        // Edge weight depends on mode
        const densityB = b.segId ? getDensityWeight(b.segId) : 1.0;
        const weight = mode === 'walking' ? dist : dist * densityB;

        const densityA = a.segId ? getDensityWeight(a.segId) : 1.0;
        const weightReverse = mode === 'walking' ? dist : dist * densityA;

        graph[a.id].push({ to: b.id, cost: weight, dist, lat: b.lat, lng: b.lng });
        graph[b.id].push({ to: a.id, cost: weightReverse, dist, lat: a.lat, lng: a.lng });
      }
    }
  }

  // Build position lookup for heuristic
  const pos = {};
  nodes.forEach((n) => (pos[n.id] = { lat: n.lat, lng: n.lng }));

  return { graph, pos, nodes };
}

/**
 * A* algorithm
 */
function aStar(graph, pos, startId, goalId) {
  const goalPos = pos[goalId];

  const openSet = new Set([startId]);
  const cameFrom = {};
  const gScore = {};
  const fScore = {};

  Object.keys(graph).forEach((id) => {
    gScore[id] = Infinity;
    fScore[id] = Infinity;
  });

  gScore[startId] = 0;
  fScore[startId] = haversine(
    pos[startId].lat,
    pos[startId].lng,
    goalPos.lat,
    goalPos.lng
  );

  while (openSet.size > 0) {
    // Get node in openSet with lowest fScore
    let current = null;
    let lowestF = Infinity;
    for (const id of openSet) {
      if (fScore[id] < lowestF) {
        lowestF = fScore[id];
        current = id;
      }
    }

    if (current === goalId) {
      // Reconstruct path
      const path = [];
      let node = goalId;
      while (node) {
        path.unshift({ id: node, lat: pos[node].lat, lng: pos[node].lng });
        node = cameFrom[node];
      }
      return path;
    }

    openSet.delete(current);

    for (const edge of graph[current] || []) {
      const tentativeG = gScore[current] + edge.cost;
      if (tentativeG < gScore[edge.to]) {
        cameFrom[edge.to] = current;
        gScore[edge.to] = tentativeG;
        fScore[edge.to] =
          tentativeG +
          haversine(edge.lat, edge.lng, goalPos.lat, goalPos.lng);
        openSet.add(edge.to);
      }
    }
  }

  return null; // No path found
}

/**
 * Calculate the safest + shortest route from point A to point B.
 * Returns GeoJSON-compatible coordinate array + metadata for both driving and walking.
 */
function calculateRoute(fromLat, fromLng, toLat, toLng) {
  const directDist = haversine(fromLat, fromLng, toLat, toLng);
  const segments = getActiveSegments();

  const getPathData = (mode) => {
    if (segments.length === 0) {
      return {
        path: [
          { lat: fromLat, lng: fromLng },
          { lat: toLat, lng: toLng },
        ],
        totalDistanceKm: parseFloat(directDist.toFixed(2)),
        estimatedTimeMin: Math.round((directDist / (mode === 'walking' ? 5 : 40)) * 60),
        routeType: 'direct',
        avoidedSegments: 0,
      };
    }

    const { graph, pos } = buildGraph(fromLat, fromLng, toLat, toLng, mode);
    const path = aStar(graph, pos, '__from__', '__to__');

    if (!path || path.length < 2) {
      return {
        path: [
          { lat: fromLat, lng: fromLng },
          { lat: toLat, lng: toLng },
        ],
        totalDistanceKm: parseFloat(directDist.toFixed(2)),
        estimatedTimeMin: Math.round((directDist / (mode === 'walking' ? 5 : 40)) * 60),
        routeType: 'direct',
        avoidedSegments: 0,
      };
    }

    let totalDist = 0;
    for (let i = 1; i < path.length; i++) {
      totalDist += haversine(
        path[i - 1].lat,
        path[i - 1].lng,
        path[i].lat,
        path[i].lng
      );
    }

    let avoidedCount = 0;
    if (mode === 'driving') {
      const redSegments = segments.filter((s) => s.density === 'RED');
      for (const red of redSegments) {
        if (!path.some((p) => p.id === red.id)) avoidedCount++;
      }
    }

    return {
      path: path.map((p) => ({ lat: p.lat, lng: p.lng })),
      totalDistanceKm: parseFloat(totalDist.toFixed(2)),
      estimatedTimeMin: Math.round((totalDist / (mode === 'walking' ? 5 : 35)) * 60),
      routeType: 'smart',
      avoidedSegments: avoidedCount,
    };
  };

  return {
    driving: getPathData('driving'),
    walking: getPathData('walking')
  };
}

module.exports = { calculateRoute, haversine };
