const WebSocket = require('ws');
const { getGeminiServiceConfig, getProvider } = require('./ai-provider.service');
const { resolveAgent } = require('./ai-agent-router.service');
const { collectAgentContext } = require('./ai-agent-context.service');
const getOperationExecutor = () => require('./ai-operation-executor.service');
const { orchestrateTools } = require('./ai-tool-orchestrator.service');
const { computeEffectivePermissions } = require('../utils/permissionHelper');

const DEFAULT_LIVE_MODEL = 'models/gemini-2.5-flash-native-audio-preview-09-2025';
const DEFAULT_LIVE_FALLBACK_MODELS = [
  'models/gemini-2.5-flash-native-audio-preview-09-2025',
  'models/gemini-2.5-flash-native-audio-preview-12-2025',
  'models/gemini-2.0-flash-live-001',
  'models/gemini-2.0-flash-exp'
];

const normalizeModelName = (model) => {
  const raw = String(model || '').trim();
  if (!raw) return '';
  return raw.startsWith('models/') ? raw : `models/${raw}`;
};

// Upsample 8kHz Int16 PCM -> 16kHz Int16 PCM (2x linear interpolation with cross-chunk continuity)
function upsample8kTo16k(pcm8kBuf, prevSampleRef = null) {
  const samples = Math.floor(pcm8kBuf.length / 2);
  if (samples <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(samples * 4);
  let prev = prevSampleRef ? prevSampleRef.value : pcm8kBuf.readInt16LE(0);
  for (let i = 0; i < samples; i += 1) {
    const s = pcm8kBuf.readInt16LE(i * 2);
    const mid = (prev + s) >> 1;
    out.writeInt16LE(mid, i * 4);
    out.writeInt16LE(s, i * 4 + 2);
    prev = s;
  }
  if (prevSampleRef) prevSampleRef.value = prev;
  return out;
}

// Downsample 24kHz Int16 PCM -> 8kHz Int16 PCM (3:1 with 5-tap low-pass anti-aliasing filter [1,3,4,3,1]/12)
function downsample24kTo8k(pcm24kBuf) {
  const samples24 = Math.floor(pcm24kBuf.length / 2);
  const samples8 = Math.floor(samples24 / 3);
  if (samples8 <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(samples8 * 2);
  const readAt = (idx) => {
    const clamped = Math.max(0, Math.min(samples24 - 1, idx));
    return pcm24kBuf.readInt16LE(clamped * 2);
  };
  for (let i = 0; i < samples8; i += 1) {
    const c = i * 3 + 1;
    const val = Math.round(
      (readAt(c - 2) + 3 * readAt(c - 1) + 4 * readAt(c) + 3 * readAt(c + 1) + readAt(c + 2)) / 12
    );
    out.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return out;
}

const LIVE_TOOL_DECLARATIONS = [
  {
    functionDeclarations: [
      {
        name: 'consult_kashtrix_agents',
        description:
          'Delegate any troubleshooting, customer inquiry, billing/invoice/renewal check, TR-069/ONU/ONT/Wi-Fi diagnostics, OLT/MikroTik/NOC network check, ticket creation, or operational task to the specialized Kashtrix AI agents (NOC, Support, Billing, Finance, Sales, Inventory, Field Operations, Voice, Manager). Always use English ASCII for names, usernames, and queries.',
        parameters: {
          type: 'OBJECT',
          properties: {
            query: {
              type: 'STRING',
              description: 'Full user request or troubleshooting question in English (transliterate any Nepali/Hindi/Devanagari names to English ASCII) to pass to the specialist agent.'
            },
            preferredAgentSlug: {
              type: 'STRING',
              description: 'Optional specialist slug: noc, support, billing, finance, sales, inventory, field-operations, hr, ceo, voice, manager.'
            }
          },
          required: ['query']
        }
      },
      {
        name: 'lookup_customer_or_caller',
        description:
          'Look up an ISP customer account by phone number, username, name, or customer ID to get subscription status, package, expiry date, due balance, and linked ONU/TR-069/Wi-Fi info. IMPORTANT: Database names and usernames are stored in English ASCII. Always transliterate non-English names (e.g. "कल्याण कुमार कर्ण" -> "Kalyan Kumar Karna") into English before calling.',
        parameters: {
          type: 'OBJECT',
          properties: {
            search: {
              type: 'STRING',
              description: 'Phone number, PPPoE username, customer name in English ASCII (e.g. "Kalyan Kumar Karna"), or customer ID.'
            }
          },
          required: ['search']
        }
      },
      {
        name: 'escalate_to_human_agent',
        description:
          'Request a human support agent to take over the live SIP phone call with a popup notification showing customer details and intent. Call this whenever the customer asks to talk to a human/representative, has an unresolved issue, or needs human intervention.',
        parameters: {
          type: 'OBJECT',
          properties: {
            reason: {
              type: 'STRING',
              description: 'Short reason why a human agent is required (e.g. "Customer requested human support for billing dispute").'
            },
            intentSummary: {
              type: 'STRING',
              description: 'Clear summary of the customer intent, issue, and what was discussed so far.'
            },
            customerSearch: {
              type: 'STRING',
              description: 'Optional customer name (in English ASCII), username, or phone number to attach full customer details.'
            }
          },
          required: ['reason', 'intentSummary']
        }
      },
      {
        name: 'record_call_outcome',
        description:
          'OUTBOUND CALLS ONLY: Save the verified result of this phone conversation for the staff member who requested the call. Call this as soon as the customer has answered the purpose of the call (e.g. whether their internet is working), BEFORE saying goodbye.',
        parameters: {
          type: 'OBJECT',
          properties: {
            objectiveAnswered: { type: 'BOOLEAN', description: 'True if the customer actually answered the call objective.' },
            internetWorking: { type: 'STRING', description: 'yes, no, partially, or unknown (only if the call was about internet/service status).' },
            customerFeedback: { type: 'STRING', description: 'What the customer actually said, in English, faithful to their words.' },
            summary: { type: 'STRING', description: 'One or two sentence English summary of the conversation for the staff member.' },
            followUpNeeded: { type: 'BOOLEAN', description: 'True if a ticket, technician visit, callback, or other follow-up is required.' },
            followUpNote: { type: 'STRING', description: 'What follow-up is needed, if any.' }
          },
          required: ['summary']
        }
      },
      {
        name: 'end_phone_call',
        description:
          'Hang up the live phone call after you have said a short goodbye. Use it when the conversation is complete, the customer asks to end, or nobody is responding.',
        parameters: {
          type: 'OBJECT',
          properties: {
            reason: { type: 'STRING', description: 'Short reason for ending the call.' }
          }
        }
      }
    ]
  }
];

class GeminiLiveService {
  constructor(manager, prisma) {
    this.manager = manager;
    this.prisma = prisma;
    this.sessions = new Map(); // clientId -> session state
  }

  async handle(clientId, message = {}) {
    const type = String(message.type || '');
    const data = message.data && typeof message.data === 'object' ? message.data : {};

    switch (type) {
      case 'gemini:live:start':
        await this.startSession(clientId, data);
        break;
      case 'gemini:live:audio':
        this.pushAudio(clientId, data);
        break;
      case 'gemini:live:text':
        this.pushText(clientId, data);
        break;
      case 'gemini:live:stop':
        this.stopSession(clientId, 'Stopped by user');
        break;
      default:
        break;
    }
  }

  async resolveApiKey(ispId) {
    const cfg = await getGeminiServiceConfig(this.prisma, ispId);
    if (cfg?.key) return cfg.key;
    const envKey = String(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
    return envKey || '';
  }

  async resolveUserForTools(client) {
    if (!this.prisma) return null;
    if (client?.userId) {
      try {
        const user = await this.prisma.user.findUnique({
          where: { id: Number(client.userId) },
          include: {
            role: {
              include: {
                permissions: { include: { permission: true } }
              }
            },
            userPermissions: { include: { permission: true } }
          }
        });
        if (user) {
          return {
            ...user,
            roleName: user.role?.name || null,
            permissions: computeEffectivePermissions(user.role?.permissions, user.userPermissions).permissionNames
          };
        }
      } catch {}
    }
    // Fallback admin/system context for headless SIP AI calls
    if (client?.ispId) {
      try {
        const admin = await this.prisma.user.findFirst({
          where: { ispId: Number(client.ispId), isDeleted: false },
          orderBy: { id: 'asc' },
          include: {
            role: {
              include: {
                permissions: { include: { permission: true } }
              }
            },
            userPermissions: { include: { permission: true } }
          }
        });
        if (admin) {
          return {
            ...admin,
            roleName: admin.role?.name || 'Administrator',
            permissions: computeEffectivePermissions(admin.role?.permissions, admin.userPermissions).permissionNames
          };
        }
      } catch {}
    }
    return { id: 1, ispId: Number(client?.ispId || 1), name: client?.userName || 'AI Voice Agent', permissions: [] };
  }

  async buildSystemInstruction(client, extraContext = '', defaultLanguage = '') {
    let ispName = 'Kashtrix ISP';
    if (client?.ispId && this.prisma) {
      try {
        const isp = await this.prisma.iSP.findUnique({
          where: { id: Number(client.ispId) },
          select: { companyName: true }
        });
        if (isp?.companyName) ispName = isp.companyName;
      } catch {}
    }

    const role = String(client?.role || 'User').trim();
    const userName = String(client?.userName || 'User').trim();
    const isCustomer = role.toLowerCase().includes('customer');
    const lang = String(defaultLanguage || '').trim();
    const langRule = lang && lang.toLowerCase() !== 'auto'
      ? `DEFAULT LANGUAGE: Always greet and speak in ${lang} by default (unless the speaker clearly speaks in another language, in which case you may match them).`
      : 'Match the speaker language automatically (English, Hindi, Nepali, Maithili, Bhojpuri, Tharu, or Hinglish).';

    return [
      `You are Kashtrix Live AI Voice Support Assistant for ${ispName}.`,
      `You are in a live real-time voice conversation with ${userName} (Role: ${role}).`,
      isCustomer
        ? 'Help the customer with Internet troubleshooting, Wi-Fi, NetTV, billing/renewal, or new plan inquiries.'
        : 'Help the caller or staff member by troubleshooting issues and delegating real operational tasks to our specialized Kashtrix AI agents.',
      'IMPORTANT: Whenever someone asks to check customer accounts, troubleshoot internet/ONU/ONT/TR-069/MikroTik/OLT/VLAN/BNG, check bills/invoices/renewals, or create tickets, IMMEDIATELY call `consult_kashtrix_agents` or `lookup_customer_or_caller` on the very first turn. NEVER ask the user for permission to check (do NOT say "Should I check?" or "Please wait while I ask the agent"). Wait for the toolResponse and speak the exact real data directly in the user language. Always transliterate any Nepali/Hindi/Devanagari customer names into English ASCII (e.g. "कल्याण कुमार कर्ण" -> "Kalyan Kumar Karna") when calling tools. If the caller explicitly asks for a human agent or the issue requires human intervention, call `escalate_to_human_agent` with their intent summary and reason.',
      'Wait patiently if the user pauses briefly, then reply promptly in short, warm, natural spoken sentences. Never output internal reasoning or markdown headings.',
      langRule,
      extraContext
    ]
      .filter(Boolean)
      .join(' ');
  }

  async translateToAgentEnglish(ispId, rawQuery, provider) {
    const clean = String(rawQuery || '').trim();
    if (!clean) return '';
    // Check if query has non-ASCII (Devanagari etc.) or Hinglish/Nepali Romanized words
    const needsTranslation = /[^\x00-\x7F]/.test(clean) || /\b(mujhe|mera|mero|kati|kitne|chha|hai|hain|ko|ka|ke|ki|batao|dikhao|banau|banao|garna|garnu|sanchai|hoina|kisan|micro)\b/i.test(clean);
    if (!needsTranslation || !provider?.dynamicProvider) return clean;

    try {
      const devices = await this.prisma.managedDevice.findMany({
        where: { ispId, isDeleted: false },
        take: 15,
        select: { name: true, host: true, deviceType: true }
      }).catch(() => []);
      const deviceHints = devices.map(d => `${d.name} (${d.host}, ${d.deviceType})`).join('; ');
      const translatorAgent = await this.prisma.aiAgent.findFirst({
        where: { ispId, slug: 'translator', status: 'ACTIVE' }
      }).catch(() => null);

      const res = await provider.complete({
        agent: translatorAgent || {
          name: 'Language Translator AI',
          role: 'Multilingual Technical Translator',
          systemPrompt: 'Translate any Hindi/Nepali/Maithili/Bhojpuri/Tharu/Hinglish ISP or network request into one concise, exact English technical command. Match phonetic names like "माइक्रो किसान बीएनजी" or "किसान नोकिया" to the closest known device name if listed, and phonetic words like "भिल्यान्छन्/वीलैन" to "VLANs". For listing/checking VLANs on MikroTik, phrase it clearly as "List all VLANs on <device/IP> using /interface vlan print". Output ONLY the translated English sentence, nothing else.'
        },
        message: `Known devices: ${deviceHints || 'none'}\nTranslate this user request to clear English technical intent (output ONLY the English sentence):\n"${clean}"`,
        context: { records: {} },
        history: []
      });
      const translated = String(res?.content || '').replace(/^["']|["']$/g, '').trim();
      if (translated) {
        console.log(`🌐 [Translator AI] "${clean}" -> "${translated}"`);
        return translated;
      }
    } catch {}
    return clean;
  }

  async lookupCustomersBySearch(ispId, rawSearch) {
    const cleanSearch = String(rawSearch || '').trim();
    if (!cleanSearch || cleanSearch.toLowerCase() === 'unknown') return [];
    const digits = cleanSearch.replace(/\D/g, '');
    const lastDigits = digits.length >= 7 ? digits.slice(-10) : digits;
    const tokens = cleanSearch.split(/\s+/).filter(Boolean);

    const leadOr = [
      { firstName: { contains: cleanSearch, mode: 'insensitive' } },
      { lastName: { contains: cleanSearch, mode: 'insensitive' } },
      { email: { contains: cleanSearch, mode: 'insensitive' } },
      { phoneNumber: { contains: cleanSearch, mode: 'insensitive' } },
      { secondaryContactNumber: { contains: cleanSearch, mode: 'insensitive' } }
    ];
    if (tokens.length >= 2) {
      leadOr.push({
        AND: [
          { firstName: { contains: tokens[0], mode: 'insensitive' } },
          { lastName: { contains: tokens[tokens.length - 1], mode: 'insensitive' } }
        ]
      });
    }
    if (lastDigits) {
      leadOr.push({ phoneNumber: { contains: lastDigits } });
      leadOr.push({ secondaryContactNumber: { contains: lastDigits } });
    }

    const orConditions = [
      { customerUniqueId: { contains: cleanSearch, mode: 'insensitive' } },
      { idNumber: { contains: cleanSearch, mode: 'insensitive' } },
      { lead: { OR: leadOr } },
      { connectionUsers: { some: { username: { contains: cleanSearch, mode: 'insensitive' }, isDeleted: false } } }
    ];
    const numericId = Number(cleanSearch);
    if (Number.isInteger(numericId) && numericId > 0 && numericId <= 2147483647) {
      orConditions.push({ id: numericId });
    }

    return this.prisma.customer.findMany({
      where: { ispId, isDeleted: false, OR: orConditions },
      take: 5,
      select: {
        id: true,
        customerUniqueId: true,
        idNumber: true,
        lead: {
          select: {
            firstName: true,
            middleName: true,
            lastName: true,
            phoneNumber: true,
            secondaryContactNumber: true,
            email: true,
            address: true
          }
        },
        connectionUsers: {
          where: { isDeleted: false },
          take: 5,
          select: {
            id: true,
            username: true,
            isActive: true
          }
        },
        customerSubscriptions: {
          orderBy: { id: 'desc' },
          take: 3,
          select: {
            id: true,
            isActive: true,
            isTrial: true,
            planStart: true,
            planEnd: true,
            isPaused: true,
            packagePrice: { select: { packageName: true, packagePlanDetails: { select: { planName: true } } } }
          }
        }
      }
    });
  }

  async executeLiveToolCall(session, fnCall) {
    const name = String(fnCall?.name || '');
    const args = fnCall?.args && typeof fnCall.args === 'object' ? fnCall.args : {};
    const ispId = Number(session.ispId || 1);

    try {
      if (name === 'lookup_customer_or_caller') {
        const rawSearch = String(args.search || session.callerNumber || '').trim();
        const customers = await this.lookupCustomersBySearch(ispId, rawSearch);

        if (!customers.length) {
          return { found: false, message: `No customer found matching "${rawSearch}".` };
        }

        const primary = customers[0];
        const primaryName = [primary.lead?.firstName, primary.lead?.middleName, primary.lead?.lastName].filter(Boolean).join(' ');
        if (!session.toolUser) {
          session.toolUser = await this.resolveUserForTools({
            userId: session.userId,
            ispId,
            userName: session.userName
          });
        }
        const tr069Res = await getOperationExecutor().resolveCustomerTr069Devices({ prisma: this.prisma, ispId, customerId: primary.id, customerUniqueId: primary.customerUniqueId }).catch(() => null);
        const tr069Devices = tr069Res?.tr069Devices || tr069Res?.devices || [];
        const wifiOp = await getOperationExecutor().executeOperation({
          prisma: this.prisma,
          ispId,
          user: session.toolUser,
          message: `get wifi details for ${primary.connectionUsers?.[0]?.username || primaryName || rawSearch}`,
          contextMessage: `${primaryName} ${primary.connectionUsers?.[0]?.username || ''}`.trim()
        }).catch(() => null);

        return {
          found: true,
          count: customers.length,
          customers,
          tr069Devices,
          wifiDetails: wifiOp?.data || null
        };
      }

      if (name === 'record_call_outcome') {
        const outcome = {
          objectiveAnswered: args.objectiveAnswered === undefined ? null : Boolean(args.objectiveAnswered),
          internetWorking: String(args.internetWorking || 'unknown').trim().toLowerCase(),
          customerFeedback: String(args.customerFeedback || '').trim(),
          summary: String(args.summary || '').trim(),
          followUpNeeded: Boolean(args.followUpNeeded),
          followUpNote: String(args.followUpNote || '').trim(),
          recordedAt: new Date().toISOString()
        };
        session.onEvent?.('outcome', outcome);
        return { ok: true, status: 'outcome_saved', message: 'Outcome saved. Thank the customer briefly, say goodbye, then call end_phone_call.' };
      }

      if (name === 'end_phone_call') {
        const reason = String(args.reason || 'Conversation complete').trim();
        // Let the goodbye audio finish playing before hanging up
        setTimeout(() => session.onEvent?.('endCall', { reason }), 3500);
        return { ok: true, status: 'ending_call', message: 'The call will be disconnected now. Do not say anything else.' };
      }

      if (name === 'escalate_to_human_agent') {
        const reason = String(args.reason || 'Human assistance required').trim();
        const intentSummary = String(args.intentSummary || '').trim();
        const searchHint = String(args.customerSearch || session.callerNumber || '').trim();

        let customerSummary = null;
        if (searchHint && searchHint !== 'Unknown') {
          const lookupRes = await this.executeLiveToolCall(session, {
            name: 'lookup_customer_or_caller',
            args: { search: searchHint }
          }).catch(() => null);
          if (lookupRes?.found && lookupRes.customers?.[0]) {
            const c = lookupRes.customers[0];
            const sub = c.customerSubscriptions?.[0];
            customerSummary = {
              id: c.id,
              customerUniqueId: c.customerUniqueId || null,
              name: [c.lead?.firstName, c.lead?.middleName, c.lead?.lastName].filter(Boolean).join(' ') || null,
              phone: c.lead?.phoneNumber || c.lead?.secondaryContactNumber || null,
              email: c.lead?.email || null,
              address: c.lead?.address || null,
              username: c.connectionUsers?.[0]?.username || null,
              planName: sub?.packagePrice?.packagePlanDetails?.planName || sub?.packagePrice?.packageName || null,
              planEnd: sub?.planEnd || null,
              isActive: sub?.isActive ?? null
            };
          }
        }

        const handoffPayload = {
          reason,
          intentSummary,
          customer: customerSummary,
          requestedAt: new Date().toISOString()
        };
        session.onEvent?.('handoff', handoffPayload);
        return {
          ok: true,
          status: 'human_notified',
          message: 'Human support agent has been notified with customer details and intent popup. Tell the caller politely to hold for a moment while a human agent accepts the call.'
        };
      }

      if (name === 'consult_kashtrix_agents') {
        const rawQuery = String(args.query || '').trim();
        if (!rawQuery) return { ok: false, error: 'Empty query' };

        if (!session.toolUser) {
          session.toolUser = await this.resolveUserForTools({
            userId: session.userId,
            ispId,
            userName: session.userName
          });
        }

        const provider = await getProvider({ prisma: this.prisma, ispId });
        const translatedQuery = await this.translateToAgentEnglish(ispId, rawQuery, provider);
        const callerPrefix = session.callerNumber
          ? `[Live Phone Call Context: Caller Number=${session.callerNumber}${session.callerCustomer ? `, Customer=${session.callerCustomer.name} (${session.callerCustomer.customerUniqueId || session.callerCustomer.id}), Username=${session.callerCustomer.username || 'N/A'}, Plan=${session.callerCustomer.planName || 'N/A'}, Address=${session.callerCustomer.address || 'N/A'}` : ''}] `
          : '';
        const query = `${callerPrefix}${translatedQuery}`;

        const routed = await resolveAgent(this.prisma, ispId, query, null);
        let agent = routed?.agent || null;
        if (args.preferredAgentSlug) {
          const preferred = await this.prisma.aiAgent.findFirst({
            where: { ispId, slug: String(args.preferredAgentSlug).trim(), status: 'ACTIVE' }
          });
          if (preferred) agent = preferred;
        }
        if (!agent) {
          agent = await this.prisma.aiAgent.findFirst({
            where: { ispId, status: 'ACTIVE' },
            orderBy: { id: 'asc' }
          });
        }

        const agentLabel = agent ? `${agent.name} (${agent.role || agent.slug})` : 'Kashtrix Specialist Agent';
        session.onEvent?.('transcript', {
          role: 'system',
          text: `Consulting ${agentLabel}...`,
          isFinal: true
        });

        const [context, runtimeTools, runtimePermissions, runtimeKnowledge] = await Promise.all([
          agent
            ? collectAgentContext({
                prisma: this.prisma,
                ispId,
                agent,
                message: query,
                currentMessage: query,
                user: session.toolUser
              }).catch(() => ({ records: {} }))
            : Promise.resolve({ records: {} }),
          agent ? this.prisma.aiAgentTool.findMany({ where: { agentId: agent.id, enabled: true } }).catch(() => []) : Promise.resolve([]),
          agent ? this.prisma.aiAgentPermission.findMany({ where: { agentId: agent.id } }).catch(() => []) : Promise.resolve([]),
          agent ? this.prisma.aiAgentKnowledgeSource.findMany({ where: { agentId: agent.id, enabled: true } }).catch(() => []) : Promise.resolve([])
        ]);

        // Use the exact same orchestrateTools pipeline as Studio Chat so SSH/API/NOC tools execute live!
        if (agent && provider?.dynamicProvider) {
          try {
            const isReadOnlyQuery = !/\b(delete|drop|reboot|restart|shutdown|wipe|reset|remove|create\s+nas)\b/i.test(query);
            const execMsg = isReadOnlyQuery
              ? `${query} (Authorized live read/check command — run runSshCommand / getDeviceStatus directly, do NOT call requestAgentApproval.)`
              : query;
            const orchestration = await orchestrateTools({
              provider,
              prisma: this.prisma,
              ispId,
              conversationId: null,
              user: session.toolUser,
              agent,
              runtime: { tools: runtimeTools, permissions: runtimePermissions, knowledge: runtimeKnowledge },
              state: {},
              history: [],
              message: execMsg,
              resolvedMessage: query,
              context,
              approved: isReadOnlyQuery,
              requestId: `live-${Date.now()}`
            });
            const summaryText = orchestration?.providerResult?.content || '';
            if (!orchestration?.operation?.approvalRequired && (orchestration?.operation || summaryText)) {
              return {
                ok: true,
                translatedQuery: query,
                consultedAgent: agentLabel,
                operation: orchestration?.operation?.operation || null,
                summary: summaryText,
                data: orchestration?.operation?.data || null
              };
            }
          } catch (orchErr) {
            console.warn('[GeminiLive orchestrateTools fallback]', orchErr.message);
          }
        }

        const operation = await getOperationExecutor().executeOperation({
          prisma: this.prisma,
          ispId,
          user: session.toolUser,
          message: query,
          contextMessage: query
        }).catch((err) => ({ operation: 'error', error: err.message }));

        if (operation && !operation.error) {
          return {
            ok: true,
            translatedQuery: query,
            consultedAgent: agentLabel,
            operation: operation.operation,
            data: operation.data || operation
          };
        }

        if (provider?.dynamicProvider) {
          const specialistReply = await provider
            .complete({
              agent: agent || { name: 'Kashtrix Specialist', role: 'Support', systemPrompt: 'You are a helpful ISP specialist.' },
              message: query,
              context,
              history: []
            })
            .catch(() => null);
          if (specialistReply?.content) {
            return {
              ok: true,
              translatedQuery: query,
              consultedAgent: agentLabel,
              summary: specialistReply.content,
              records: context?.records || {}
            };
          }
        }

        return {
          ok: true,
          translatedQuery: query,
          consultedAgent: agentLabel,
          records: context?.records || {},
          note: operation?.error || 'Context retrieved for live voice answer.'
        };
      }

      return { ok: false, error: `Unknown tool: ${name}` };
    } catch (err) {
      console.error(`❌ [GeminiLive Tool Error] ${name}:`, err.message);
      return { ok: false, error: err.message || 'Tool execution failed' };
    }
  }

  async startSession(clientId, options = {}) {
    const client = this.manager.clients.get(clientId);
    if (!client) return;

    this.stopSession(clientId, 'Restarting session', true);

    const apiKey = await this.resolveApiKey(client.ispId);
    if (!apiKey) {
      this.manager.sendToClient(clientId, 'gemini.live.error', {
        message: 'Gemini API key is not configured. Please set it in Master Settings > Services (GEMINI) or GEMINI_API_KEY.'
      });
      return;
    }

    const requestedModel = normalizeModelName(options.model || process.env.GEMINI_LIVE_MODEL || DEFAULT_LIVE_MODEL);
    const candidateModels = [...new Set([requestedModel, ...DEFAULT_LIVE_FALLBACK_MODELS].filter(Boolean))];
    const voiceName = String(options.voice || 'Aoede').trim() || 'Aoede';
    const defaultLanguage = String(options.language || '').trim();
    const preferredAgentSlug = String(options.preferredAgentSlug || '').trim();
    const scope = String(options.scope || '').trim();
    const scopeParts = [];
    if (scope === 'workforce_office') {
      scopeParts.push(
        'STRICT WORKGROUP OFFICE SCOPE: This Live Voice session is exclusively for Kashtrix AI Virtual Workgroup Office operations (AI agents, task auditing, NOC/MikroTik/OLT/TR-069/VLAN troubleshooting, support tickets, billing/finance/sales/HR workforce tasks, and ISP customer lookups). Do NOT discuss unrelated outside topics; politely redirect any off-topic question back to Kashtrix Virtual Workgroup Office tasks.'
      );
    }
    if (preferredAgentSlug) {
      scopeParts.push(
        `The user opened Live Voice from Kashtrix AI Virtual Workgroup Office targeting specialist "${preferredAgentSlug}". Prefer passing preferredAgentSlug="${preferredAgentSlug}" to consult_kashtrix_agents when relevant.`
      );
    }
    const systemInstruction = await this.buildSystemInstruction(client, scopeParts.join(' '), defaultLanguage);

    const session = {
      id: clientId,
      clientId,
      ispId: client.ispId,
      userId: client.userId,
      userName: client.userName,
      apiKey,
      voiceName,
      systemInstruction,
      candidateModels,
      modelIndex: 0,
      includeTranscription: true,
      includeVadConfig: true,
      includeTools: true,
      ready: false,
      closed: false,
      ws: null,
      toolUser: null,
      onEvent: (eventName, payload) => {
        if (eventName === 'status') this.manager.sendToClient(clientId, 'gemini.live.status', payload);
        else if (eventName === 'audio') this.manager.sendToClient(clientId, 'gemini.live.audio', payload);
        else if (eventName === 'transcript') this.manager.sendToClient(clientId, 'gemini.live.transcript', payload);
        else if (eventName === 'interrupted') this.manager.sendToClient(clientId, 'gemini.live.interrupted', payload);
        else if (eventName === 'turnComplete') this.manager.sendToClient(clientId, 'gemini.live.turnComplete', payload);
        else if (eventName === 'error') this.manager.sendToClient(clientId, 'gemini.live.error', payload);
      }
    };
    this.sessions.set(clientId, session);
    this.connectNextModel(session);
  }

  /**
   * Headless Gemini Live bridge for inbound SIP Softphone calls.
   * Accepts 8kHz Int16 PCM from RTP and emits 8kHz Int16 PCM back to RTP.
   */
  async startSipBridge({ ispId, call, model, voice, language, outbound = null, onAudio8k, onInterrupted, onTranscript, onHandoff, onOutcome, onEndCall, onStatus, onError }) {
    const bridgeId = `sip_${ispId}_${call?.callId || Date.now()}`;
    this.stopSession(bridgeId, 'Restarting SIP AI bridge', true);

    const apiKey = await this.resolveApiKey(ispId);
    if (!apiKey) {
      onError?.('Gemini API key is not configured for AI Live SIP answering.');
      return null;
    }

    const requestedModel = normalizeModelName(model || process.env.GEMINI_LIVE_MODEL || DEFAULT_LIVE_MODEL);
    const candidateModels = [...new Set([requestedModel, ...DEFAULT_LIVE_FALLBACK_MODELS].filter(Boolean))];
    const voiceName = String(voice || 'Aoede').trim() || 'Aoede';
    const defaultLanguage = String(language || 'English').trim() || 'English';
    const callerNum = String(call?.remoteNumber || 'Unknown').trim();
    let callerName = String(call?.remoteName || callerNum).trim();
    let callerCustomer = null;
    try {
      const matched = await this.lookupCustomersBySearch(ispId, callerNum);
      if (matched.length > 0) {
        const c = matched[0];
        const sub = c.customerSubscriptions?.[0];
        const fullName = [c.lead?.firstName, c.lead?.middleName, c.lead?.lastName].filter(Boolean).join(' ').trim();
        callerCustomer = {
          id: c.id,
          customerUniqueId: c.customerUniqueId || null,
          name: fullName || callerName,
          phone: c.lead?.phoneNumber || callerNum,
          email: c.lead?.email || null,
          address: c.lead?.address || null,
          username: c.connectionUsers?.[0]?.username || null,
          planName: sub?.packagePrice?.packagePlanDetails?.planName || sub?.packagePrice?.packageName || null,
          planEnd: sub?.planEnd || null,
          isActive: sub?.isActive ?? null,
        };
        if (fullName) callerName = fullName;
      }
    } catch {}

    const callerContextNote = callerCustomer
      ? `Matched Customer Record: Name="${callerCustomer.name}", CustomerID="${callerCustomer.customerUniqueId || callerCustomer.id}", Username="${callerCustomer.username || 'N/A'}", Phone="${callerCustomer.phone}", Plan="${callerCustomer.planName || 'N/A'}", Active=${callerCustomer.isActive}, Address="${callerCustomer.address || 'N/A'}".`
      : `No pre-matched customer record found for "${callerNum}". Ask for their username/name/phone if they need account-specific checks.`;

    const isOutbound = Boolean(outbound);
    const objective = String(outbound?.objective || '').trim() || 'Check with the customer whether their internet and services are working properly and collect their feedback.';
    const requestedBy = String(outbound?.requestedBy || 'the support team').trim();
    const outboundInstruction = isOutbound
      ? [
          `This is an OUTBOUND phone call that YOU placed on behalf of ${requestedBy} to "${callerName}" (${callerNum}). The customer has just picked up.`,
          callerContextNote,
          `CALL OBJECTIVE: ${objective}`,
          outbound?.context ? `Background known to staff: ${String(outbound.context).slice(0, 1200)}` : '',
          `IMPORTANT OUTBOUND CALL TIMING (PSTN/GSM EARLY-ANSWER HANDLING): The phone trunk may connect while the customer's phone is still ringing (you might hear ringback tones "tuuu... tuuu..." or silence for 5–20 seconds before the human picks up). DO NOT speak your main greeting into ringback tones! Wait until you hear a human voice (like "Hello", "Haan", "Namaste", "Ji"). The moment a human speaks, IMMEDIATELY greet them by name in ${defaultLanguage} (under 15 words), introduce yourself from the ISP, and ask the objective question directly. If they say "Hello?" again, answer them immediately and naturally.`,
          `STRICT LANGUAGE RULE: Speak in ${defaultLanguage} (or match Hindi/Nepali/English if the customer speaks in one of those). Keep every spoken turn short (1–2 sentences max, natural phone pace). IMPORTANT: Do NOT call lookup_customer_or_caller unless you genuinely lack information not already in the Matched Customer Record above. Listen carefully to their feedback, confirm you understood, then call record_call_outcome, thank them, and call end_phone_call.`,
          'As soon as you have their answer, call record_call_outcome with what they actually said (never invent an answer). Then thank them, say a short goodbye, and call end_phone_call.',
          'If they ask to speak to a person, call escalate_to_human_agent. If nobody responds after you speak twice, call record_call_outcome with objectiveAnswered=false and then end_phone_call.'
        ].filter(Boolean).join(' ')
      : '';

    const systemInstruction = isOutbound
      ? await this.buildSystemInstruction(
          { ispId, userName: `${callerName} (${callerNum})`, role: 'Customer (outbound call)' },
          outboundInstruction,
          defaultLanguage
        )
      : await this.buildSystemInstruction(
      { ispId, userName: `${callerName} (${callerNum})`, role: 'Phone Caller' },
      `This is a live incoming SIP phone call from phone number "${callerNum}". ${callerContextNote} Greet the caller briefly in one short sentence in ${defaultLanguage} (use their name if known) and ask how you can help. When they ask about their account, internet, billing, or any issue, use lookup_customer_or_caller or consult_kashtrix_agents to get real answers from Kashtrix agents.`,
      defaultLanguage
    );

    const session = {
      id: bridgeId,
      clientId: bridgeId,
      ispId,
      userId: null,
      userName: callerName,
      callerNumber: callerNum,
      callerCustomer,
      apiKey,
      voiceName,
      systemInstruction,
      candidateModels,
      modelIndex: 0,
      includeTranscription: true,
      includeVadConfig: true,
      includeTools: true,
      ready: false,
      closed: false,
      ws: null,
      toolUser: null,
      isSipBridge: true,
      transcriptHistory: [],
      onEvent: (eventName, payload) => {
        if (eventName === 'status') {
          console.log(`🤖 [GeminiLive SIP ${ispId}] status=${payload?.status} model=${payload?.model || ''}`);
          onStatus?.(payload);
          if (payload?.status === 'ready' && !session.greetedOnce) {
            session.greetedOnce = true;
            if (!isOutbound) {
              // Inbound call: caller is already on the line, greet immediately
              this.pushText(bridgeId, {
                text: `[Phone call connected from ${callerName} (${callerNum}). Greet the caller briefly in ${defaultLanguage} and ask how you can help.]`
              });
            } else {
              // Outbound call: wait briefly for human "Hello" (avoids speaking into PSTN ringback tone before pickup!).
              // If no speech arrives within 7s (e.g. direct SIP extension that answered silently), say a brief "Hello?" prompt.
              session.outboundWaitTimer = setTimeout(() => {
                if (!session.closed && session.ready && !(session.transcriptHistory || []).length) {
                  this.pushText(bridgeId, {
                    text: `[Outbound line to ${callerName} (${callerNum}) is connected. If nobody has spoken yet, say a short "Hello, ${callerName} ji?" in ${defaultLanguage} and wait for them to respond before stating the full message.]`
                  });
                }
              }, 7000);
              if (typeof session.outboundWaitTimer.unref === 'function') session.outboundWaitTimer.unref();
            }
          } else if (payload?.status === 'ready' && session.greetedOnce && session.reconnectCount > 0) {
            // Seamlessly resume mid-call without repeating the greeting
            const recentLines = (session.transcriptHistory || []).slice(-8).map(t => `${t.role}: ${t.text}`).join(' | ');
            this.pushText(bridgeId, {
              text: `[Audio stream reconnected mid-call. DO NOT greet or introduce yourself again. Already discussed: ${recentLines || 'already greeted'}. Continue naturally in ${defaultLanguage} from where the conversation left off.]`
            });
          }
        } else if (eventName === 'audio' && payload?.pcmBase64) {
          const pcm24 = Buffer.from(payload.pcmBase64, 'base64');
          const pcm8 = downsample24kTo8k(pcm24);
          if (pcm8.length) onAudio8k?.(pcm8);
        } else if (eventName === 'interrupted') {
          console.log(`🤖 [GeminiLive SIP ${ispId}] interrupted (caller spoke)`);
          onInterrupted?.();
        } else if (eventName === 'transcript') {
          if (payload?.text?.trim()) {
            const clean = payload.text.trim();
            if (clean !== '<noise>') {
              const last = session.transcriptHistory[session.transcriptHistory.length - 1];
              if (last && last.role === payload.role) {
                last.text = `${last.text} ${clean}`.slice(-300);
              } else {
                session.transcriptHistory.push({ role: payload.role, text: clean });
                if (session.transcriptHistory.length > 20) session.transcriptHistory = session.transcriptHistory.slice(-20);
              }
            }
            console.log(`💬 [GeminiLive SIP ${ispId}] ${payload.role}: ${clean}`);
          }
          onTranscript?.(payload);
        } else if (eventName === 'handoff') {
          console.log(`🙋 [GeminiLive SIP ${ispId}] Human handoff requested: ${payload?.reason}`);
          onHandoff?.(payload);
        } else if (eventName === 'outcome') {
          console.log(`📝 [GeminiLive SIP ${ispId}] Call outcome recorded: ${payload?.summary}`);
          onOutcome?.(payload);
        } else if (eventName === 'endCall') {
          console.log(`📴 [GeminiLive SIP ${ispId}] AI ended call: ${payload?.reason}`);
          onEndCall?.(payload);
        } else if (eventName === 'error') {
          console.error(`❌ [GeminiLive SIP ${ispId}] error:`, payload?.message || 'SIP AI error');
          onError?.(payload?.message || 'SIP AI error');
        }
      }
    };

    this.sessions.set(bridgeId, session);
    this.connectNextModel(session);

    // Batch 20ms RTP frames into 60ms (960 bytes @ 8kHz) chunks for low-latency, click-free Gemini VAD
    let rxAccum = Buffer.alloc(0);
    const prevSampleRef = { value: 0 };
    return {
      bridgeId,
      pushCallerAudio8k: (pcm8kBuf) => {
        if (!pcm8kBuf?.length || session.closed || !session.ready) return;
        rxAccum = Buffer.concat([rxAccum, pcm8kBuf]);
        if (rxAccum.length >= 960) {
          const chunk = rxAccum;
          rxAccum = Buffer.alloc(0);
          const pcm16 = upsample8kTo16k(chunk, prevSampleRef);
          if (pcm16.length) {
            this.pushAudio(bridgeId, { pcmBase64: pcm16.toString('base64'), sampleRate: 16000 });
          }
        }
      },
      stop: () => {
        rxAccum = Buffer.alloc(0);
        this.stopSession(bridgeId, 'SIP call ended', true);
      }
    };
  }

  connectNextModel(session) {
    if (session.closed) return;
    const model = session.candidateModels[session.modelIndex];
    if (!model) {
      session.onEvent?.('error', {
        message: 'No compatible Gemini Live Audio model responded for this API key.'
      });
      this.stopSession(session.id, 'No compatible model', true);
      return;
    }

    session.ready = false;
    session.onEvent?.('status', { status: 'connecting', model });

    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(session.apiKey)}`;
    const geminiWs = new WebSocket(url);
    session.ws = geminiWs;

    geminiWs.on('open', () => {
      if (session.closed || session.ws !== geminiWs) return;
      const activeSystemInstruction =
        session.reconnectCount > 0 && Array.isArray(session.transcriptHistory) && session.transcriptHistory.length > 0
          ? `${session.systemInstruction} [IMPORTANT RECONNECT CONTEXT: You ALREADY greeted the caller and are mid-conversation. NEVER repeat the greeting or re-introduce yourself. Previous transcript: ${session.transcriptHistory.slice(-8).map(t => `${t.role}: ${t.text}`).join(' | ')}]`
          : session.systemInstruction;

      const setupPayload = {
        setup: {
          model,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: session.voiceName
                }
              }
            }
          },
          systemInstruction: {
            parts: [{ text: activeSystemInstruction }]
          },
          ...(session.includeTools ? { tools: LIVE_TOOL_DECLARATIONS } : {}),
          ...(session.includeVadConfig
            ? {
                realtimeInputConfig: {
                  automaticActivityDetection: {
                    disabled: false,
                    prefixPaddingMs: 200,
                    silenceDurationMs: 650
                  }
                }
              }
            : {}),
          ...(session.includeTranscription
            ? {
                inputAudioTranscription: {},
                outputAudioTranscription: {}
              }
            : {})
        }
      };
      geminiWs.send(JSON.stringify(setupPayload));
    });

    geminiWs.on('message', async (raw) => {
      if (session.closed || session.ws !== geminiWs) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.setupComplete) {
        session.ready = true;
        session.onEvent?.('status', { status: 'ready', model });
        return;
      }

      // Handle Gemini Live function/tool calls to Kashtrix Specialist Agents
      if (msg.toolCall?.functionCalls?.length) {
        console.log(`🔧 [GeminiLive] toolCall: ${msg.toolCall.functionCalls.map(f => f.name).join(', ')}`);
        session.pendingToolCall = true;
        session.onEvent?.('status', { status: 'processing', model });
        try {
          const functionResponses = [];
          for (const fnCall of msg.toolCall.functionCalls) {
            const result = await this.executeLiveToolCall(session, fnCall);
            functionResponses.push({
              id: fnCall.id,
              name: fnCall.name,
              response: JSON.parse(JSON.stringify(result ?? { ok: false }))
            });
          }
          if (!session.closed && session.ws === geminiWs && geminiWs.readyState === WebSocket.OPEN) {
            geminiWs.send(JSON.stringify({ toolResponse: { functionResponses } }));
            // Brief settle pause before resuming audio streaming so Gemini Live doesn't race audio vs toolResponse
            await new Promise((r) => setTimeout(r, 180));
          }
        } finally {
          session.pendingToolCall = false;
          if (!session.closed) {
            session.onEvent?.('status', { status: 'ready', model });
          }
        }
        return;
      }

      const sc = msg.serverContent;
      if (!sc) return;

      if (sc.interrupted) {
        session.onEvent?.('interrupted', {});
      }

      if (sc.inputTranscription?.text) {
        session.onEvent?.('transcript', {
          role: 'user',
          text: sc.inputTranscription.text,
          isFinal: Boolean(sc.inputTranscription.finished)
        });
      }

      if (sc.outputTranscription?.text) {
        session.onEvent?.('transcript', {
          role: 'assistant',
          text: sc.outputTranscription.text,
          isFinal: Boolean(sc.outputTranscription.finished)
        });
      }

      const parts = sc.modelTurn?.parts || [];
      for (const part of parts) {
        if (part.inlineData?.data && String(part.inlineData.mimeType || '').startsWith('audio/')) {
          session.onEvent?.('audio', {
            pcmBase64: part.inlineData.data,
            mimeType: part.inlineData.mimeType,
            sampleRate: 24000
          });
        }
        // Skip internal model thinking text (part.thought === true); spoken words arrive via outputTranscription
        if (part.text && !part.thought && !sc.outputTranscription?.text) {
          session.onEvent?.('transcript', {
            role: 'assistant',
            text: part.text,
            isFinal: false
          });
        }
      }

      if (sc.turnComplete) {
        session.onEvent?.('turnComplete', {});
      }
    });

    geminiWs.on('close', (code, reasonBuf) => {
      if (session.closed || session.ws !== geminiWs) return;
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      console.warn(`[GeminiLive] WS closed (model=${model}, code=${code}, ready=${session.ready}, reason=${reason || 'none'})`);
      if (!session.ready) {
        if (session.includeVadConfig && /realtimeInputConfig|automaticActivityDetection|unknown name|invalid/i.test(reason)) {
          session.includeVadConfig = false;
          this.connectNextModel(session);
          return;
        }
        if (session.includeTranscription && /transcription|unknown name|invalid/i.test(reason)) {
          session.includeTranscription = false;
          this.connectNextModel(session);
          return;
        }
        if (session.includeTools && /tools|functionDeclarations|unknown name|invalid/i.test(reason)) {
          session.includeTools = false;
          this.connectNextModel(session);
          return;
        }
        if (session.modelIndex + 1 < session.candidateModels.length) {
          console.warn(`[GeminiLive] Model ${model} closed (${code}: ${reason}), trying fallback...`);
          session.modelIndex += 1;
          this.connectNextModel(session);
          return;
        }
        session.onEvent?.('error', {
          message: reason || `Gemini Live connection closed (${code})`
        });
      } else if (session.isSipBridge && (session.reconnectCount || 0) < 3) {
        // Reconnect mid-call if Gemini WS drops unexpectedly while SIP call is still active
        session.reconnectCount = (session.reconnectCount || 0) + 1;
        session.pendingToolCall = false;
        if ((code === 1007 || code === 1011) && session.modelIndex + 1 < session.candidateModels.length) {
          session.modelIndex += 1;
        }
        console.warn(`🔄 [GeminiLive SIP] Reconnecting live session (attempt ${session.reconnectCount}/3, model=${session.candidateModels[session.modelIndex]})...`);
        this.connectNextModel(session);
        return;
      }
      this.stopSession(session.id, reason || `Closed (${code})`);
    });

    geminiWs.on('error', (err) => {
      if (session.closed || session.ws !== geminiWs) return;
      console.error(`[GeminiLive] WebSocket error for ${model}:`, err.message);
      if (!session.ready && session.modelIndex + 1 < session.candidateModels.length) {
        session.modelIndex += 1;
        try { geminiWs.terminate(); } catch {}
        this.connectNextModel(session);
        return;
      }
      session.onEvent?.('error', {
        message: err.message || 'Gemini Live connection error'
      });
    });
  }

  pushAudio(sessionId, data = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || !session.ready || session.pendingToolCall || !session.ws || session.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const pcmBase64 = String(data.pcmBase64 || '').trim();
    if (!pcmBase64) return;
    const sampleRate = Number(data.sampleRate || 16000);

    session.ws.send(JSON.stringify({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${sampleRate}`,
          data: pcmBase64
        }
      }
    }));
  }

  pushText(sessionId, data = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || !session.ready || !session.ws || session.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const text = String(data.text || '').trim();
    if (!text) return;

    session.ws.send(JSON.stringify({
      clientContent: {
        turns: [
          {
            role: 'user',
            parts: [{ text }]
          }
        ],
        turnComplete: true
      }
    }));
  }

  stopSession(sessionId, reason = 'Closed', silent = false) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closed = true;
    if (session.outboundWaitTimer) {
      clearTimeout(session.outboundWaitTimer);
      session.outboundWaitTimer = null;
    }
    this.sessions.delete(sessionId);

    if (session.ws) {
      try {
        if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
          session.ws.close(1000, 'Session ended');
        }
      } catch {}
      session.ws = null;
    }

    if (!silent) {
      session.onEvent?.('status', {
        status: 'closed',
        message: reason
      });
    }
  }

  handleDisconnect(clientId) {
    this.stopSession(clientId, 'Client disconnected', true);
  }
}

module.exports = GeminiLiveService;
