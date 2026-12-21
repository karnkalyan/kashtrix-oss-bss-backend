/**
 * Real-time AI Workforce Event Broadcaster & Live State Store.
 * Maintains the live operational state of all workspace agents (active checks,
 * agent-to-agent conversations, device probes, and rolling event history) and
 * emits every update over WebSocket (`ai.workforce.event`).
 */

const DEVICE_TEST_TOOLS = new Set([
  'getTR069DeviceStatus',
  'rebootTr069Device',
  'resolveCustomerIssue',
  'runDiagnostic',
  'checkDeviceConnectivity',
  'getDeviceStatus',
  'getCustomerDeviceStatus',
  'getOltStatus',
  'getOltDetails',
  'getRadiusSession',
  'getNetworkAvailability',
  'addManagedDevice',
  'createDeviceVlan',
  'configureMikrotikRadius',
  'runSshCommand',
  'runTelnetCommand',
  'runPlaywrightBrowser',
  'inspectFirewall',
  'inspectVirtualization',
  'investigateAcsServer',
  'staffPatrolNetwork',
  'staffPatrolHardware'
]);

const COLLAB_TOOLS = new Set(['consultAgent', 'requestAgentApproval', 'delegateToAgent', 'requestNewAgentHire', 'hireAiAgent']);

const workforceStoreByIsp = new Map();

function ensureIspStore(ispId) {
  const key = Number(ispId || 1);
  if (!workforceStoreByIsp.has(key)) {
    workforceStoreByIsp.set(key, {
      events: [],
      agentStates: new Map(),
      cycleCount: 0,
      lastCycleAt: null
    });
  }
  return workforceStoreByIsp.get(key);
}

function classifyToolKind(toolName) {
  if (COLLAB_TOOLS.has(toolName)) return 'COLLABORATION';
  if (DEVICE_TEST_TOOLS.has(toolName)) return 'DEVICE_TEST';
  if (toolName === 'getAgentPerformance') return 'PERFORMANCE';
  return 'DATA_CHECK';
}

function summarizeToolAction(toolName, args = {}) {
  const target =
    args.deviceName ||
    args.targetIp ||
    args.host ||
    args.customerName ||
    args.customerId ||
    args.query ||
    args.targetAgent ||
    args.approverAgent ||
    args.agentSlug ||
    args.oltName ||
    args.serialNumber ||
    '';

  switch (toolName) {
    case 'consultAgent':
      return `Consulting ${args.targetAgent || 'specialist agent'}: ${String(args.request || args.question || '').slice(0, 120)}`;
    case 'requestAgentApproval':
      return `Requesting permission from ${args.approverAgent || 'executive agent'}: ${String(args.actionTitle || '').slice(0, 100)}`;
    case 'delegateToAgent':
      return `Delegating task to ${args.targetAgent || 'specialist agent'}: ${String(args.title || args.instructions || '').slice(0, 100)}`;
    case 'runDiagnostic':
    case 'checkDeviceConnectivity':
      return `Running live SSH/Ping diagnostic${target ? ` on ${target}` : ''}${args.pingTarget ? ` -> ${args.pingTarget}` : ''}`;
    case 'getTR069DeviceStatus':
      return `Testing TR-069 / ACS router status${target ? ` for ${target}` : ''}`;
    case 'getCustomerSummary':
    case 'getCustomerBillingSummary':
    case 'getCustomerTickets':
    case 'getCustomerDeviceStatus':
      return `Checking customer ${toolName.replace(/^getCustomer/, '').toLowerCase() || 'profile'}${target ? ` (${target})` : ''}`;
    case 'getOltStatus':
    case 'getOltDetails':
      return `Inspecting OLT health & optical ports${target ? ` (${target})` : ''}`;
    case 'getDeviceStatus':
      return `Polling managed network devices & TR-069 health${target ? ` (${target})` : ''}`;
    case 'getRadiusSession':
      return `Verifying RADIUS/PPPoE active session${target ? ` (${target})` : ''}`;
    case 'getAgentPerformance':
      return `Gathering live AI workforce performance telemetry (${args.days || 30}d)`;
    default:
      return `Executing ${toolName}${target ? ` (${target})` : ''}`;
  }
}

function deriveAgentMood(event = {}) {
  if (event.type === 'agent_resting' || event.action === 'REST' || event.status === 'RESTING' || event.status === 'PAUSED') return 'rest';
  if (event.type === 'device_testing' || event.action === 'DEVICE_TEST') return 'testing';
  if (event.type === 'agent_communicating' || event.type === 'agent_responded' || event.action === 'COLLABORATION' || event.action === 'CONSULT' || event.action === 'CONSULT_REPLY' || event.action === 'TEAM_SYNC') {
    return 'communicating';
  }
  if (event.status === 'WORKING' || event.type === 'staff_patrol' || event.type === 'tool_running' || event.type === 'session_started') {
    return 'working';
  }
  if (event.status === 'FAILED') return 'attention';
  return 'active';
}

function emitWorkforceEvent(ispId, event = {}, userId = null) {
  const payload = {
    id: `wf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ...event,
    timestamp: event.timestamp || new Date().toISOString()
  };

  if (ispId) {
    const store = ensureIspStore(ispId);
    store.events = [...store.events.slice(-79), payload];

    const fromKey = String(event.fromAgent?.slug || event.fromAgent?.name || '').toLowerCase();
    if (fromKey) {
      const prev = store.agentStates.get(fromKey) || { opsCount: 0, commsCount: 0, deviceChecks: 0 };
      const mood = deriveAgentMood(payload);
      store.agentStates.set(fromKey, {
        slug: event.fromAgent?.slug || fromKey,
        name: event.fromAgent?.name || fromKey,
        role: event.fromAgent?.role || prev.role || 'Specialist',
        department: event.fromAgent?.department || prev.department || 'Operations',
        mood,
        currentAction: payload.summary || prev.currentAction || 'Monitoring live department queue',
        currentTarget: payload.target || payload.toAgent?.name || prev.currentTarget || null,
        speakingTo: payload.toAgent?.name || null,
        speechBubble: payload.summary || '',
        lastStatus: payload.status || 'COMPLETED',
        lastDurationMs: payload.durationMs || prev.lastDurationMs || 0,
        lastActiveAt: payload.timestamp,
        opsCount: prev.opsCount + 1,
        commsCount: prev.commsCount + (mood === 'communicating' || payload.toAgent ? 1 : 0),
        deviceChecks: prev.deviceChecks + (mood === 'testing' ? 1 : 0)
      });
    }

    const toKey = String(event.toAgent?.slug || event.toAgent?.name || '').toLowerCase();
    if (toKey && toKey !== fromKey) {
      const prevTo = store.agentStates.get(toKey) || { opsCount: 0, commsCount: 0, deviceChecks: 0 };
      store.agentStates.set(toKey, {
        slug: event.toAgent?.slug || toKey,
        name: event.toAgent?.name || toKey,
        role: event.toAgent?.role || prevTo.role || 'Specialist',
        department: event.toAgent?.department || prevTo.department || 'Operations',
        mood: payload.type === 'agent_responded' ? 'active' : 'communicating',
        currentAction: payload.type === 'agent_communicating' ? `Receiving inquiry from ${event.fromAgent?.name || 'teammate'}` : (prevTo.currentAction || 'Coordinating with team'),
        currentTarget: event.fromAgent?.name || null,
        speakingTo: event.fromAgent?.name || null,
        speechBubble:
          payload.type === 'agent_communicating' && payload.action !== 'TEAM_SYNC'
            ? `Reviewing request from ${event.fromAgent?.name || 'team'}...`
            : (prevTo.speechBubble || payload.summary || ''),
        lastStatus: payload.status || 'ACTIVE',
        lastDurationMs: prevTo.lastDurationMs || 0,
        lastActiveAt: payload.timestamp,
        opsCount: prevTo.opsCount,
        commsCount: prevTo.commsCount + 1,
        deviceChecks: prevTo.deviceChecks
      });
    }
  }

  try {
    if (global.wsManager) {
      if (ispId) {
        global.wsManager.broadcastToRoom(`isp_${ispId}`, 'ai.workforce.event', payload);
      } else if (userId) {
        global.wsManager.sendToUser(userId, 'ai.workforce.event', payload);
      }
    }
  } catch (_) {
    // Non-fatal: WebSocket may have no connected clients
  }

  return payload;
}

function getWorkforceSnapshot(ispId) {
  const store = ensureIspStore(ispId);
  return {
    cycleCount: store.cycleCount,
    lastCycleAt: store.lastCycleAt,
    agentStates: Object.fromEntries(store.agentStates.entries()),
    events: store.events.slice(-60)
  };
}

function markWorkforceCycle(ispId) {
  const store = ensureIspStore(ispId);
  store.cycleCount += 1;
  store.lastCycleAt = new Date().toISOString();
  return { cycleCount: store.cycleCount, lastCycleAt: store.lastCycleAt };
}

module.exports = {
  DEVICE_TEST_TOOLS,
  COLLAB_TOOLS,
  classifyToolKind,
  summarizeToolAction,
  emitWorkforceEvent,
  getWorkforceSnapshot,
  markWorkforceCycle
};
