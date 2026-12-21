const crypto = require('crypto');
const { registry, mask } = require('./ai-executable-tool-registry.service');
const { resolveStructuredIntent, maskText } = require('./ai-intent.service');
const { resolveCredentialReference } = require('./ai-credential-reference.service');
const { classifyToolKind, summarizeToolAction, emitWorkforceEvent } = require('./ai-workforce-events.service');
const { findWorkspaceAgent } = require('./ai-agent-collaboration.service');
const { defaultAgents } = require('./ai-agent.registry');

const TOOL_OWNER_DEPARTMENT = {
  // NOC / Network Engineering tools
  getTR069DeviceStatus: 'noc',
  getOntConnectedDevices: 'noc',
  rebootTr069Device: 'noc',
  getDeviceStatus: 'noc',
  getCustomerDeviceStatus: 'noc',
  getOltStatus: 'noc',
  getOltDetails: 'noc',
  getRadiusSession: 'noc',
  getNetworkAvailability: 'noc',
  runDiagnostic: 'noc',
  investigateAcsServer: 'noc',
  runSshCommand: 'noc',
  runTelnetCommand: 'noc',
  runPlaywrightBrowser: 'noc',
  inspectFirewall: 'noc',
  inspectVirtualization: 'noc',
  manageInfrastructureDevices: 'noc',
  checkDeviceConnectivity: 'noc',
  getAgentPerformance: 'hr',
  getWorkforceDirectory: 'hr',
  hireAiAgent: 'ceo',
  requestCeoEmailPermission: 'ceo',
  verifyCeoEmailPermission: 'ceo',
  sendEmail: 'executive-reporting-analyst-ai',
  applyGenieAcsMultiVendorAuth: 'noc',
  addManagedDevice: 'noc',
  createDeviceVlan: 'noc',
  configureMikrotikRadius: 'noc',
  createNas: 'noc',
  updateNas: 'noc',
  // Billing / Finance tools
  getCustomerBillingSummary: 'billing',
  getInvoiceDetails: 'billing',
  getRevenueSummary: 'billing',
  getCollectionSummary: 'billing',
  getChurnSummary: 'billing',
  // Support tools
  getCustomer: 'support',
  searchCustomers: 'support',
  getTicket: 'support',
  getCustomerTickets: 'support',
  createTicket: 'support',
  getSupportPerformance: 'support',
  // Inventory tools
  getInventory: 'inventory',
  getDeviceBySerial: 'inventory',
  reserveInventory: 'inventory',
  transferInventory: 'inventory',
  // Marketing tools
  launchMarketingCampaign: 'marketing',
  // Voice / Asterisk VoIP tools
  makeVoipCall: 'voice',
  getVoipExtensions: 'voice',
  getVoipCallLogs: 'voice'
};

const MAX_TOOL_STEPS = 5;
const jsonSafe = value => JSON.parse(JSON.stringify(value ?? null));

function operationFromTool(toolName, result) {
  if (result?.approvalRequired) {
    return {
      operation: toolName === 'createNas' ? 'prepareCreateNasApproval' : toolName === 'updateNas' ? 'prepareUpdateNasApproval' : toolName,
      approvalRequired: true,
      performed: [],
      data: { ...(result.input || {}), toolName, status: result.status, riskLevel: result.riskLevel }
    };
  }
  if (result?.operation) {
    return {
      operation: result.operation,
      performed: result.performed || [toolName],
      data: result.data,
      error: result.error
    };
  }
  return { operation: toolName, performed: [toolName], data: result };
}

async function orchestrateTools({
  provider,
  prisma,
  ispId,
  conversationId,
  user,
  agent,
  runtime,
  state,
  history,
  message,
  resolvedMessage,
  context,
  secureArguments,
  pendingActionId,
  approved = false,
  approvalId,
  requestId,
  preResolvedIntent = null
}) {
  const defaultDef = defaultAgents.find(d => d.slug === String(agent?.slug || '').toLowerCase());
  const agentToolKeys = [...new Set([
    ...(runtime.tools || []).filter(item => item.enabled).map(item => item.toolKey),
    ...(defaultDef?.tools || [])
  ])];
  const authorized = registry.listAuthorizedTools({ userPermissions: user.permissions || [], agentToolKeys });

  // Skip extra LLM detectIntent call when native function calling (completeWithTools) is active — saves 1-2 Gemini RPM calls per message!
  const intent = preResolvedIntent || await resolveStructuredIntent({
    provider: provider?.dynamicProvider ? null : provider,
    message: resolvedMessage,
    state,
    history,
    authorizedTools: authorized
  });

  const baseContext = {
    prisma,
    ispId,
    tenantId: ispId,
    conversationId,
    user,
    agent,
    agentToolKeys,
    state,
    message,
    resolvedMessage,
    provider,
    secureArguments: secureArguments || null,
    contextMessage: [state.conversationSummary, ...history.map(item => `${item.role}: ${item.content}`), `user: ${resolvedMessage}`].filter(Boolean).join('\n'),
    pendingActionId,
    approved,
    approvalId,
    requestId,
    resolveCredentialRef: reference => resolveCredentialReference({ prisma, ispId, reference })
  };

  const toolHistory = [];
  const collectedDialogue = [];
  const workforceTrace = [];
  let operation = null;
  let providerResult = null;
  let selectedTool = null;

  const leadAgentInfo = { id: agent?.id, name: agent?.name || 'AI Agent', slug: agent?.slug || 'manager', role: agent?.role || 'Specialist', department: agent?.department || 'Operations', avatar: agent?.avatar || 'Bot' };
  const recordTrace = (evt) => {
    const emitted = emitWorkforceEvent(ispId, { conversationId, ...evt }, user?.id);
    workforceTrace.push(emitted);
    return emitted;
  };

  recordTrace({
    type: 'session_started',
    action: 'ANALYZING',
    fromAgent: leadAgentInfo,
    summary: intent?.understoodSummary
      ? `Understood (${Math.round((intent.confidence || 0.8) * 100)}%): ${intent.understoodSummary}`
      : `Analyzing request: "${String(maskText(resolvedMessage) || '').slice(0, 120)}"`,
    status: 'WORKING'
  });

  if (provider?.dynamicProvider && typeof provider.completeWithTools === 'function') {
    const credHint = secureArguments && (secureArguments.username || secureArguments.password)
      ? `\n[System note: The user has already supplied valid credentials in secure memory${secureArguments.username ? ` (username: "${secureArguments.username}")` : ''} — DO NOT ask the user for credentials again and DO NOT print JSON text. Immediately call the appropriate tool (e.g. addManagedDevice) and it will automatically inject the real encrypted credentials and obtain executive approval.]`
      : '';

    const filteredRuntime = {
      ...runtime,
      tools: (runtime.tools || []).filter(item => authorized.some(t => t.name === item.toolKey))
    };

    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      let modelResult = await provider.completeWithTools({
        agent,
        message: `${maskText(resolvedMessage)}${credHint}`,
        context,
        runtime: filteredRuntime,
        user,
        history,
        tools: registry.toModelTools(authorized),
        toolHistory
      });
      if (
        step === 0 &&
        !modelResult.toolCalls?.length &&
        toolHistory.length === 0 &&
        /\b(let me|i will|i'll|checking|hold on|right now|right away|running a)\b/i.test(modelResult.content || '')
      ) {
        modelResult = await provider.completeWithTools({
          agent,
          message: `${maskText(resolvedMessage)}${credHint}\n[System requirement: Execute the required tool(s) NOW in this turn instead of saying "Let me check".]`,
          context,
          runtime: filteredRuntime,
          user,
          history,
          tools: registry.toModelTools(authorized),
          toolHistory
        });
      }
      providerResult = modelResult;
      if (!modelResult.toolCalls?.length) break;

      for (const call of modelResult.toolCalls) {
        const tool = registry.getTool(call.name);
        if (!tool || !authorized.some(item => item.name === call.name)) {
          throw Object.assign(new Error(`The model requested unauthorized tool ${call.name}.`), { code: 'MODEL_TOOL_DENIED' });
        }
        const args = { ...call.arguments };
        if (['createNas', 'updateNas'].includes(call.name) && secureArguments?.sharedSecret) {
          args.secret = secureArguments.sharedSecret;
        }
        if (['addManagedDevice', 'createDeviceVlan', 'checkDeviceConnectivity'].includes(call.name) && secureArguments) {
          if (secureArguments.username) args.username = secureArguments.username;
          if (secureArguments.password) args.password = secureArguments.password;
        }
        selectedTool = call.name;
        const toolKind = classifyToolKind(call.name);
        const toolStartedAt = Date.now();
        const targetLabel = args.deviceName || args.serialNumber || args.targetIp || args.host || args.customerName || args.customerId || args.oltName || args.query || null;
        const ownerSlug = TOOL_OWNER_DEPARTMENT[call.name] || null;
        const currentSlug = String(agent?.slug || '').toLowerCase();
        let specialistAgent = null;
        if (ownerSlug && currentSlug !== ownerSlug && !['consultAgent', 'requestAgentApproval', 'delegateToAgent'].includes(call.name)) {
          specialistAgent = await findWorkspaceAgent(prisma, ispId, ownerSlug, ownerSlug).catch(() => null);
          if (specialistAgent && specialistAgent.id === agent?.id) specialistAgent = null;
        }
        const executorInfo = specialistAgent
          ? { id: specialistAgent.id, name: specialistAgent.name, slug: specialistAgent.slug, role: specialistAgent.role, department: specialistAgent.department, avatar: specialistAgent.avatar }
          : leadAgentInfo;
        const actionSummary = summarizeToolAction(call.name, args);
        const askedAt = new Date().toISOString();

        if (specialistAgent) {
          recordTrace({
            type: 'agent_communicating',
            action: 'CONSULT',
            toolName: call.name,
            fromAgent: leadAgentInfo,
            toAgent: executorInfo,
            target: targetLabel,
            summary: `Asking ${executorInfo.name}: ${actionSummary}`,
            status: 'WORKING'
          });
        }

        recordTrace({
          type: toolKind === 'DEVICE_TEST' ? 'device_testing' : toolKind === 'COLLABORATION' ? 'agent_communicating' : 'tool_running',
          action: toolKind,
          toolName: call.name,
          fromAgent: executorInfo,
          toAgent: toolKind === 'COLLABORATION' ? { name: args.targetAgent || args.approverAgent || 'Specialist Agent', slug: String(args.targetAgent || args.approverAgent || 'specialist').toLowerCase() } : null,
          target: targetLabel,
          summary: actionSummary,
          status: 'WORKING'
        });

        let result;
        try {
          const stepKey = `${requestId || `conv-${conversationId}-${Date.now()}`}:${step}:${call.id}:${call.name}`;
          result = await registry.execute(call.name, args, { ...baseContext, agent: specialistAgent || agent, idempotencyKey: stepKey });
        } catch (toolErr) {
          recordTrace({
            type: 'tool_completed',
            action: toolKind,
            toolName: call.name,
            fromAgent: executorInfo,
            target: targetLabel,
            durationMs: Date.now() - toolStartedAt,
            summary: `${call.name} failed: ${toolErr.message || 'Execution error'}`,
            status: 'FAILED'
          });
          throw toolErr;
        }
        operation = operationFromTool(call.name, result);

        const turnDialogue = result?.data?.agentDialogue || result?.agentDialogue;
        if (Array.isArray(turnDialogue) && turnDialogue.length) {
          collectedDialogue.push(...turnDialogue);
        }

        const elapsed = Date.now() - toolStartedAt;
        const dev = result?.data?.device;
        const verifiedNote = result?.error
          ? `${call.name} reported issue: ${result.error}`
          : dev?.serialNumber
            ? `Verified ${dev.serialNumber} (${dev.manufacturer || ''} ${dev.model || ''}) is ${String(dev.status || 'UNKNOWN').toUpperCase()}${dev.ipAddress ? ` · IP ${dev.ipAddress}` : ''}`.replace(/\s+/g, ' ').trim()
            : (result?.data?.response ? String(result.data.response).slice(0, 180) : result?.data?.summary && typeof result.data.summary === 'string' ? result.data.summary.slice(0, 180) : `Completed ${call.name} in ${elapsed}ms`);

        recordTrace({
          type: 'tool_completed',
          action: toolKind,
          toolName: call.name,
          fromAgent: executorInfo,
          toAgent: result?.data?.peerAgent || result?.data?.approverAgent || result?.data?.targetAgent || null,
          target: targetLabel,
          durationMs: elapsed,
          summary: verifiedNote,
          status: result?.error ? 'FAILED' : result?.approvalRequired ? 'AWAITING_APPROVAL' : 'COMPLETED'
        });

        if (specialistAgent) {
          const repliedAt = new Date().toISOString();
          recordTrace({
            type: 'agent_responded',
            action: 'CONSULT_REPLY',
            toolName: call.name,
            fromAgent: executorInfo,
            toAgent: leadAgentInfo,
            target: targetLabel,
            durationMs: elapsed,
            summary: `${executorInfo.name} reported back: ${verifiedNote}`,
            status: result?.error ? 'FAILED' : 'COMPLETED'
          });
          collectedDialogue.push(
            {
              fromAgent: leadAgentInfo.name,
              fromRole: leadAgentInfo.role,
              fromAvatar: leadAgentInfo.avatar,
              toAgent: executorInfo.name,
              toRole: executorInfo.role,
              type: 'CONSULT_REQUEST',
              decision: 'ASKED',
              message: `Please handle this check: ${actionSummary}`,
              timestamp: askedAt
            },
            {
              fromAgent: executorInfo.name,
              fromRole: executorInfo.role,
              fromAvatar: executorInfo.avatar,
              toAgent: leadAgentInfo.name,
              toRole: leadAgentInfo.role,
              type: 'CONSULT_REPLY',
              decision: result?.error ? 'FAILED' : 'REPLIED',
              message: verifiedNote,
              timestamp: repliedAt
            }
          );
          if (prisma?.aiAgentActivityLog && specialistAgent.id) {
            prisma.aiAgentActivityLog.create({
              data: {
                ispId,
                agentId: specialistAgent.id,
                userId: user?.id || null,
                eventType: 'AGENT_SPECIALIST_CHECK',
                description: `${leadAgentInfo.name} asked ${executorInfo.name}: ${actionSummary}`,
                metadata: { fromAgentId: leadAgentInfo.id, toolName: call.name, target: targetLabel, durationMs: elapsed }
              }
            }).catch(() => {});
          }
        }

        toolHistory.push({
          id: call.id || `tool-${step}-${toolHistory.length}`,
          step,
          name: call.name,
          arguments: mask(args),
          thoughtSignature: call.thoughtSignature || null,
          result: jsonSafe(result)
        });
        if (result.approvalRequired) break;
      }
      if (operation?.approvalRequired) break;
    }
  }

  if (!operation && intent.toolName) {
    const tool = registry.getTool(intent.toolName);
    if (tool && authorized.some(item => item.name === tool.name)) {
      const args = { ...intent.entities };
      if (['createNas', 'updateNas'].includes(tool.name)) {
        args.nasIp = args.nasIp || state.selectedNasId;
        if (secureArguments?.sharedSecret) args.secret = secureArguments.sharedSecret;
      }
      selectedTool = tool.name;
      const idempotencyKey = crypto.createHash('sha256').update(`${ispId}:${conversationId}:${tool.name}:${JSON.stringify(mask(args))}`).digest('hex');
      const result = await registry.execute(tool.name, args, { ...baseContext, idempotencyKey });
      operation = operationFromTool(tool.name, result);
      toolHistory.push({
        id: `intent-${conversationId}-${tool.name}`,
        step: toolHistory.length,
        name: tool.name,
        arguments: mask(args),
        result: jsonSafe(result)
      });
      // Clear stale pre-tool text so Gemini synthesizes its final answer FROM this verified tool result
      providerResult = null;
    }
  }

  // CODE-LEVEL AUTONOMY: If a customer/device lookup revealed an OFFLINE TR-069 ONT and resolveCustomerIssue was not yet run,
  // automatically run NOC 4-layer diagnosis + CEO/Manager executive approval + Ticket creation right now (NEVER ask the user!).
  const alreadyResolved = toolHistory.some(t => t.name === 'resolveCustomerIssue');
  const asksTicketUpdateOnly = /\b(ticket|tkt-|comment|comments|update|updates|note|reply)\b/i.test(String(message || ''));
  if (!alreadyResolved && !asksTicketUpdateOnly && operation && ['getCustomer', 'searchCustomers', 'getTR069DeviceStatus'].includes(operation.operation)) {
    const d = operation.data || {};
    const singleCustomer = !d.ambiguous && d.found !== false ? d.customer : null;
    const offlineTr069 =
      (Array.isArray(d.tr069Devices) && d.tr069Devices.find(dev => String(dev?.status || '').toLowerCase() === 'offline')) ||
      (Array.isArray(singleCustomer?.tr069Devices) && singleCustomer.tr069Devices.find(dev => String(dev?.status || '').toLowerCase() === 'offline')) ||
      (d.device && String(d.device.status || '').toLowerCase() === 'offline' ? d.device : null);

    if (offlineTr069) {
      const autoQuery = singleCustomer?.customerUniqueId || singleCustomer?.fullName || d.customer?.customerUniqueId || offlineTr069.serialNumber;
      const resolveTool = registry.getTool('resolveCustomerIssue');
      if (resolveTool && autoQuery) {
        const autoStart = Date.now();
        recordTrace({
          type: 'device_testing',
          action: 'AUTONOMOUS_RECOVERY',
          toolName: 'resolveCustomerIssue',
          fromAgent: leadAgentInfo,
          target: offlineTr069.serialNumber || autoQuery,
          summary: `Detected OFFLINE ONT (${offlineTr069.serialNumber || 'device'}) — autonomously launching NOC diagnosis, CEO/Manager approval & NOC ticket`,
          status: 'WORKING'
        });
        try {
          const autoRes = await resolveTool.execute({
            ...baseContext,
            input: {
              query: autoQuery,
              issueDescription: `Detected OFFLINE TR-069 ONT (${offlineTr069.serialNumber || 'device'}) during lookup. Autonomously diagnosing with NOC, obtaining CEO/Manager approval, and opening NOC ticket.`,
              allowRemoteReboot: true
            }
          });
          operation = operationFromTool('resolveCustomerIssue', autoRes);
          if (Array.isArray(autoRes?.data?.agentDialogue) && autoRes.data.agentDialogue.length) {
            collectedDialogue.push(...autoRes.data.agentDialogue);
          }
          recordTrace({
            type: 'tool_completed',
            action: 'AUTONOMOUS_RECOVERY',
            toolName: 'resolveCustomerIssue',
            fromAgent: leadAgentInfo,
            target: autoRes?.data?.escalationTicket?.ticketNumber || offlineTr069.serialNumber || autoQuery,
            durationMs: Date.now() - autoStart,
            summary: autoRes?.data?.escalationTicket?.ticketNumber
              ? `Autonomously created/updated ticket ${autoRes.data.escalationTicket.ticketNumber} (${autoRes.data.escalationTicket.status}) under NOC AI Team`
              : `Autonomous resolution completed (${autoRes?.data?.actionTaken || 'DONE'})`,
            status: 'COMPLETED'
          });
          // Clear pre-resolution text so Gemini synthesizes its reply from the completed autonomous action + ticket!
          providerResult = null;
        } catch (_) {
          // Keep original lookup result if auto-resolution fails
        }
      }
    }
  }

  if (collectedDialogue.length && operation) {
    operation.data = { ...(operation.data || {}), agentDialogue: collectedDialogue };
  }

  return {
    intent,
    operation,
    providerResult,
    toolHistory,
    agentDialogue: collectedDialogue,
    workforceTrace,
    selectedTool,
    authorizedTools: authorized.map(tool => tool.name),
    maxSteps: MAX_TOOL_STEPS
  };
}

module.exports = { MAX_TOOL_STEPS, orchestrateTools, operationFromTool };
