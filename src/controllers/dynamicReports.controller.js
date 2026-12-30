const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { getBranchFilter, getBranchCustomerFilter } = require('../utils/branchHelper');
const { logAudit } = require('../utils/auditLogger');
const dashboardController = require('./dashboard.controller');
const {
  convertToCSV,
  sendExcelResponse,
  sendPDFResponse,
  getIspInfo,
  withIspRows
} = require('./report.controller');

const DATA_SOURCES_META = {
  customers: {
    key: 'customers',
    label: 'Customers & Subscriptions',
    fields: [
      { key: 'id', label: 'DB ID', type: 'number' },
      { key: 'customerUniqueId', label: 'Customer ID', type: 'string' },
      { key: 'fullName', label: 'Full Name', type: 'string' },
      { key: 'username', label: 'Username', type: 'string' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'email', label: 'Email', type: 'string' },
      { key: 'address', label: 'Address', type: 'string' },
      { key: 'status', label: 'Account Status', type: 'string' },
      { key: 'isFree', label: 'Free Account', type: 'boolean' },
      { key: 'isTrial', label: 'Trial Account', type: 'boolean' },
      { key: 'organizationName', label: 'Organization', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'planName', label: 'Plan Name', type: 'string' },
      { key: 'packageName', label: 'Package Name', type: 'string' },
      { key: 'planStart', label: 'Plan Start Date', type: 'date' },
      { key: 'planEnd', label: 'Plan Expiry Date', type: 'date' },
      { key: 'daysRemaining', label: 'Days Remaining', type: 'number' },
      { key: 'createdAt', label: 'Created Date', type: 'date' }
    ]
  },
  invoices: {
    key: 'invoices',
    label: 'Billing Invoices & Orders',
    fields: [
      { key: 'id', label: 'Order ID', type: 'number' },
      { key: 'invoiceNumber', label: 'Invoice Number', type: 'string' },
      { key: 'orderDate', label: 'Billing Date', type: 'date' },
      { key: 'dueDate', label: 'Due Date', type: 'date' },
      { key: 'customerUniqueId', label: 'Customer ID', type: 'string' },
      { key: 'customerName', label: 'Customer Name', type: 'string' },
      { key: 'username', label: 'Username', type: 'string' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'organizationName', label: 'Organization', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'packageName', label: 'Plan / Package', type: 'string' },
      { key: 'discountAmount', label: 'Discount (NPR)', type: 'number' },
      { key: 'totalAmount', label: 'Total Amount (NPR)', type: 'number' },
      { key: 'status', label: 'Invoice Status', type: 'string' },
      { key: 'isPaid', label: 'Is Paid', type: 'boolean' },
      { key: 'paymentMode', label: 'Payment Mode', type: 'string' },
      { key: 'accountingSynced', label: 'Accounting Synced', type: 'boolean' },
      { key: 'accountingInvoiceId', label: 'Accounting Ref ID', type: 'string' },
      { key: 'remarks', label: 'Remarks', type: 'string' }
    ]
  },
  collections: {
    key: 'collections',
    label: 'Collections & Recharges',
    fields: [
      { key: 'id', label: 'Order ID', type: 'number' },
      { key: 'orderDate', label: 'Collection Date', type: 'date' },
      { key: 'invoiceNumber', label: 'Invoice / Receipt #', type: 'string' },
      { key: 'customerUniqueId', label: 'Customer ID', type: 'string' },
      { key: 'customerName', label: 'Customer Name', type: 'string' },
      { key: 'username', label: 'Username', type: 'string' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'organizationName', label: 'Organization', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'planName', label: 'Plan', type: 'string' },
      { key: 'packageName', label: 'Package', type: 'string' },
      { key: 'totalAmount', label: 'Amount (NPR)', type: 'number' },
      { key: 'discountAmount', label: 'Discount (NPR)', type: 'number' },
      { key: 'paymentMode', label: 'Payment Mode', type: 'string' },
      { key: 'rechargeType', label: 'Type (NEW / RENEW)', type: 'string' },
      { key: 'isPaid', label: 'Is Paid', type: 'boolean' }
    ]
  },
  expiring: {
    key: 'expiring',
    label: 'Expiring & Expired Subscribers',
    fields: [
      { key: 'customerUniqueId', label: 'Customer ID', type: 'string' },
      { key: 'fullName', label: 'Customer Name', type: 'string' },
      { key: 'username', label: 'Username', type: 'string' },
      { key: 'phoneNumber', label: 'Phone', type: 'string' },
      { key: 'organizationName', label: 'Organization', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'planName', label: 'Plan', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'isTrial', label: 'Trial', type: 'boolean' },
      { key: 'isOnline', label: 'Online', type: 'boolean' },
      { key: 'planStart', label: 'Plan Start', type: 'date' },
      { key: 'planEnd', label: 'Expiry Date', type: 'date' },
      { key: 'daysRemaining', label: 'Days Remaining', type: 'number' }
    ]
  },
  wallet_transactions: {
    key: 'wallet_transactions',
    label: 'Wallet Transactions & Ledger',
    fields: [
      { key: 'id', label: 'ID', type: 'number' },
      { key: 'createdAt', label: 'Date & Time', type: 'date' },
      { key: 'transactionType', label: 'Transaction Type', type: 'string' },
      { key: 'fromEntityType', label: 'From Entity', type: 'string' },
      { key: 'toEntityType', label: 'To Entity', type: 'string' },
      { key: 'amount', label: 'Amount (NPR)', type: 'number' },
      { key: 'paymentMethod', label: 'Payment Method', type: 'string' },
      { key: 'referenceNumber', label: 'Reference No', type: 'string' },
      { key: 'performedByName', label: 'Performed By', type: 'string' },
      { key: 'notes', label: 'Notes', type: 'string' }
    ]
  },
  leads: {
    key: 'leads',
    label: 'Leads (CRM)',
    fields: [
      { key: 'id', label: 'Lead ID', type: 'number' },
      { key: 'fullName', label: 'Lead Name', type: 'string' },
      { key: 'phone', label: 'Phone', type: 'string' },
      { key: 'email', label: 'Email', type: 'string' },
      { key: 'address', label: 'Address', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'source', label: 'Source', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'assignedTo', label: 'Assigned To', type: 'string' },
      { key: 'convertedToCustomer', label: 'Converted', type: 'boolean' },
      { key: 'createdAt', label: 'Created Date', type: 'date' }
    ]
  },
  tickets: {
    key: 'tickets',
    label: 'Support Tickets',
    fields: [
      { key: 'ticketNumber', label: 'Ticket #', type: 'string' },
      { key: 'title', label: 'Title', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'priority', label: 'Priority', type: 'string' },
      { key: 'category', label: 'Category', type: 'string' },
      { key: 'customerUniqueId', label: 'Customer ID', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'assignedTo', label: 'Assigned To', type: 'string' },
      { key: 'createdAt', label: 'Created Date', type: 'date' },
      { key: 'resolvedAt', label: 'Resolved Date', type: 'date' }
    ]
  },
  tasks: {
    key: 'tasks',
    label: 'Tasks & Work Orders',
    fields: [
      { key: 'id', label: 'Task ID', type: 'number' },
      { key: 'title', label: 'Title', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'priority', label: 'Priority', type: 'string' },
      { key: 'customerUniqueId', label: 'Customer ID', type: 'string' },
      { key: 'branchName', label: 'Branch', type: 'string' },
      { key: 'assignedTo', label: 'Assigned To', type: 'string' },
      { key: 'createdBy', label: 'Created By', type: 'string' },
      { key: 'durationMinutes', label: 'Duration (Mins)', type: 'number' },
      { key: 'createdAt', label: 'Created Date', type: 'date' }
    ]
  },
  bulk_inventory: {
    key: 'bulk_inventory',
    label: 'Bulk Stock Inventory',
    fields: [
      { key: 'id', label: 'ID', type: 'number' },
      { key: 'name', label: 'Item Name', type: 'string' },
      { key: 'unit', label: 'Unit', type: 'string' },
      { key: 'totalQuantity', label: 'Total Qty', type: 'number' },
      { key: 'availableQuantity', label: 'Available Qty', type: 'number' },
      { key: 'assignedQuantity', label: 'Assigned Qty', type: 'number' },
      { key: 'usedQuantity', label: 'Used Qty', type: 'number' },
      { key: 'updatedAt', label: 'Updated Date', type: 'date' }
    ]
  },
  nas: {
    key: 'nas',
    label: 'NAS Servers & Sessions',
    fields: [
      { key: 'id', label: 'ID', type: 'number' },
      { key: 'nasname', label: 'NAS IP / Host', type: 'string' },
      { key: 'shortname', label: 'Short Name', type: 'string' },
      { key: 'type', label: 'Type', type: 'string' },
      { key: 'activeSessions', label: 'Active Sessions', type: 'number' },
      { key: 'isActive', label: 'Is Active', type: 'boolean' },
      { key: 'isDefault', label: 'Default NAS', type: 'boolean' },
      { key: 'createdAt', label: 'Created Date', type: 'date' }
    ]
  },
  olts: {
    key: 'olts',
    label: 'OLT Network Infrastructure',
    fields: [
      { key: 'id', label: 'ID', type: 'number' },
      { key: 'name', label: 'OLT Name', type: 'string' },
      { key: 'ipAddress', label: 'IP Address', type: 'string' },
      { key: 'vendor', label: 'Vendor', type: 'string' },
      { key: 'model', label: 'Model', type: 'string' },
      { key: 'status', label: 'Status', type: 'string' },
      { key: 'totalPorts', label: 'Total Ports', type: 'number' },
      { key: 'usedPorts', label: 'Used Ports', type: 'number' },
      { key: 'availablePorts', label: 'Available Ports', type: 'number' },
      { key: 'activeSubscribers', label: 'Active Subscribers', type: 'number' }
    ]
  }
};

const DASHBOARD_COMPONENTS_META = [
  { key: 'overview_kpis', dashboard: 'Overview Dashboard', label: 'Core Overview KPIs (Customers, Leads, Tickets, Revenue, Expiring)' },
  { key: 'overview_monthly_revenue', dashboard: 'Overview Dashboard', label: 'Monthly Revenue (6-Month Series)' },
  { key: 'overview_alerts', dashboard: 'Overview Dashboard', label: 'System Alerts Snapshot (Tickets, Offline OLTs, Disabled Services)' },
  { key: 'main_kpis', dashboard: 'Main & Today Dashboard', label: 'Operations KPIs (Online, Offline, Trial, Free, Expired, Range Revenue)' },
  { key: 'main_org_report', dashboard: 'Main & Today Dashboard', label: 'Organization & Branch Performance Matrix' },
  { key: 'main_online_payments', dashboard: 'Main & Today Dashboard', label: 'Online Payment Channels Breakdown' },
  { key: 'main_7day_trend', dashboard: 'Main & Today Dashboard', label: 'Last 7 Days Trend (New / Renew / Expired)' },
  { key: 'expiring_kpis', dashboard: 'Expiring Dashboard', label: 'Expiry Window Buckets (Today, Tomorrow, 3 Days, 7 Days, Expired)' },
  { key: 'customer_kpis', dashboard: 'Customer Dashboard', label: 'Customer Active / Trial / Online / Offline KPIs' },
  { key: 'customer_plan_distribution', dashboard: 'Customer Dashboard', label: 'Customer Plan Distribution Breakdown' },
  { key: 'customer_branch_breakdown', dashboard: 'Customer Dashboard', label: 'Customer Branch Breakdown' },
  { key: 'finance_kpis', dashboard: 'Finance & Billing Dashboard', label: 'Finance KPIs (Total, Cash, Online, Credit Remaining)' },
  { key: 'finance_org_collection', dashboard: 'Finance & Billing Dashboard', label: 'Finance Organization Collection Matrix' },
  { key: 'finance_payment_methods', dashboard: 'Finance & Billing Dashboard', label: 'Finance Payment Method Breakdown' },
  { key: 'nas_status_summary', dashboard: 'NAS Dashboard', label: 'NAS Servers & Live Session Counts' },
  { key: 'tickets_tasks_summary', dashboard: 'Ticket & Task Dashboards', label: 'Support Tickets & Work Orders Status Summary' },
  { key: 'system_health', dashboard: 'System Information Dashboard', label: 'System Runtime, DB Latency & Infrastructure Totals' }
];

const OPERATORS_META = [
  { key: 'equals', label: 'Equals (=)' },
  { key: 'not_equals', label: 'Not Equals (!=)' },
  { key: 'contains', label: 'Contains' },
  { key: 'not_contains', label: 'Does Not Contain' },
  { key: 'starts_with', label: 'Starts With' },
  { key: 'gt', label: 'Greater Than (>)' },
  { key: 'gte', label: 'Greater or Equal (>=)' },
  { key: 'lt', label: 'Less Than (<)' },
  { key: 'lte', label: 'Less or Equal (<=)' },
  { key: 'between', label: 'Between (Start .. End)' },
  { key: 'in', label: 'In List (Comma Separated)' },
  { key: 'is_empty', label: 'Is Empty / Blank' },
  { key: 'is_not_empty', label: 'Is Not Empty' },
  { key: 'is_true', label: 'Is True / Yes' },
  { key: 'is_false', label: 'Is False / No' }
];

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function resolveRelativeDateToken(token) {
  if (token === null || token === undefined || token === '') return null;
  const s = String(token).trim().toLowerCase();
  const now = new Date();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const endOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);

  if (s === 'today') return { start: startOfDay(now), end: endOfDay(now) };
  if (s === 'yesterday') {
    const d = new Date(now);
    d.setDate(d.getDate() - 1);
    return { start: startOfDay(d), end: endOfDay(d) };
  }
  if (s === 'tomorrow') {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    return { start: startOfDay(d), end: endOfDay(d) };
  }
  if (s === 'last_7_days') {
    const d = new Date(now);
    d.setDate(d.getDate() - 7);
    return { start: startOfDay(d), end: endOfDay(now) };
  }
  if (s === 'last_30_days') {
    const d = new Date(now);
    d.setDate(d.getDate() - 30);
    return { start: startOfDay(d), end: endOfDay(now) };
  }
  if (s === 'next_7_days') {
    const d = new Date(now);
    d.setDate(d.getDate() + 7);
    return { start: startOfDay(now), end: endOfDay(d) };
  }
  if (s === 'this_month') {
    return {
      start: new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999)
    };
  }
  const parsed = new Date(String(token).trim());
  if (Number.isNaN(parsed.getTime())) return null;
  if (String(token).trim().length <= 10) {
    return { start: startOfDay(parsed), end: endOfDay(parsed) };
  }
  return { start: parsed, end: parsed };
}

function evaluateRule(row, rule, fieldMetaMap) {
  if (!rule || !rule.field) return true;
  const op = String(rule.operator || 'equals').toLowerCase();
  const fieldType = fieldMetaMap.get(rule.field)?.type || 'string';
  const rawVal = row[rule.field];

  if (op === 'is_empty') {
    return rawVal === null || rawVal === undefined || String(rawVal).trim() === '';
  }
  if (op === 'is_not_empty') {
    return rawVal !== null && rawVal !== undefined && String(rawVal).trim() !== '';
  }
  if (op === 'is_true') {
    return rawVal === true || String(rawVal).toLowerCase() === 'true' || String(rawVal) === '1';
  }
  if (op === 'is_false') {
    return rawVal === false || rawVal === null || rawVal === undefined || String(rawVal).toLowerCase() === 'false' || String(rawVal) === '0';
  }

  if (fieldType === 'date') {
    const rowDate = rawVal ? new Date(rawVal) : null;
    if (!rowDate || Number.isNaN(rowDate.getTime())) return false;
    const t = rowDate.getTime();
    const r1 = resolveRelativeDateToken(rule.value);
    if (!r1) return true;

    if (op === 'equals') return t >= r1.start.getTime() && t <= r1.end.getTime();
    if (op === 'not_equals') return t < r1.start.getTime() || t > r1.end.getTime();
    if (op === 'gt') return t > r1.end.getTime();
    if (op === 'gte') return t >= r1.start.getTime();
    if (op === 'lt') return t < r1.start.getTime();
    if (op === 'lte') return t <= r1.end.getTime();
    if (op === 'between') {
      const r2 = resolveRelativeDateToken(rule.valueTo || rule.value);
      const endMs = r2 ? r2.end.getTime() : r1.end.getTime();
      return t >= r1.start.getTime() && t <= endMs;
    }
    return true;
  }

  if (fieldType === 'number') {
    const num = Number(rawVal);
    const v1 = Number(rule.value);
    if (!Number.isFinite(num)) return false;
    if (op === 'in') {
      const targets = String(rule.value || '').split(',').map((x) => Number(x.trim())).filter(Number.isFinite);
      return targets.includes(num);
    }
    if (!Number.isFinite(v1)) return true;
    if (op === 'equals') return num === v1;
    if (op === 'not_equals') return num !== v1;
    if (op === 'gt') return num > v1;
    if (op === 'gte') return num >= v1;
    if (op === 'lt') return num < v1;
    if (op === 'lte') return num <= v1;
    if (op === 'between') {
      const v2 = Number(rule.valueTo);
      if (!Number.isFinite(v2)) return num >= v1;
      return num >= Math.min(v1, v2) && num <= Math.max(v1, v2);
    }
    return true;
  }

  const strVal = rawVal === null || rawVal === undefined ? '' : String(rawVal).trim();
  const strLower = strVal.toLowerCase();
  const target = String(rule.value ?? '').trim();
  const targetLower = target.toLowerCase();

  if (op === 'equals') return strLower === targetLower;
  if (op === 'not_equals') return strLower !== targetLower;
  if (op === 'contains') return strLower.includes(targetLower);
  if (op === 'not_contains') return !strLower.includes(targetLower);
  if (op === 'starts_with') return strLower.startsWith(targetLower);
  if (op === 'in') {
    const list = targetLower.split(',').map((s) => s.trim()).filter(Boolean);
    return list.includes(strLower);
  }
  return true;
}

function applyDynamicConditions(rows, conditions, fieldMetaMap) {
  const rules = Array.isArray(conditions?.rules)
    ? conditions.rules.filter((r) => r && r.field)
    : [];
  if (rules.length === 0) return rows;

  const logic = String(conditions?.logic || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
  return rows.filter((row) => {
    if (logic === 'OR') {
      return rules.some((r) => evaluateRule(row, r, fieldMetaMap));
    }
    return rules.every((r) => evaluateRule(row, r, fieldMetaMap));
  });
}

async function fetchSourceDataset(req, dataSource) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const branchFilter = await getBranchFilter(req);
  const customerBranchFilter = await getBranchCustomerFilter(req);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

  if (dataSource === 'customers' || dataSource === 'expiring') {
    const [branches, customers] = await Promise.all([
      prisma.branch.findMany({
        where: { ispId, isDeleted: false },
        select: { id: true, name: true, parentId: true }
      }),
      prisma.customer.findMany({
        where: { ispId, isDeleted: false, ...(customerBranchFilter || {}) },
        include: {
          lead: {
            select: {
              firstName: true,
              middleName: true,
              lastName: true,
              phoneNumber: true,
              email: true,
              address: true,
              street: true,
              district: true
            }
          },
          connectionUsers: { where: { isDeleted: false }, select: { username: true } },
          subscribedPkg: {
            select: {
              packageName: true,
              packagePlanDetails: { select: { planName: true } }
            }
          },
          customerSubscriptions: {
            orderBy: [{ isActive: 'desc' }, { planEnd: 'desc' }, { createdAt: 'desc' }],
            take: 1,
            select: {
              planStart: true,
              planEnd: true,
              isTrial: true,
              isActive: true,
              packagePrice: {
                select: {
                  packageName: true,
                  packagePlanDetails: { select: { planName: true } }
                }
              }
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      })
    ]);

    const branchById = new Map(branches.map((b) => [b.id, b]));
    return customers.map((c) => {
      const sub = c.customerSubscriptions?.[0];
      const targetBranchId = c.subBranchId || c.branchId || null;
      const b = targetBranchId ? branchById.get(targetBranchId) : null;
      const orgId = b ? (b.parentId || b.id) : null;
      const orgObj = orgId ? branchById.get(orgId) : null;
      const planEnd = sub?.planEnd ? new Date(sub.planEnd) : null;
      const daysRemaining = planEnd && !Number.isNaN(planEnd.getTime())
        ? Math.round((new Date(planEnd.getFullYear(), planEnd.getMonth(), planEnd.getDate()).getTime() - todayStart.getTime()) / (24 * 60 * 60 * 1000))
        : null;
      const fullName = c.lead
        ? [c.lead.firstName, c.lead.middleName, c.lead.lastName].filter(Boolean).join(' ').trim()
        : `Customer #${c.id}`;
      const planName =
        sub?.packagePrice?.packagePlanDetails?.planName ||
        c.subscribedPkg?.packagePlanDetails?.planName ||
        sub?.packagePrice?.packageName ||
        c.subscribedPkg?.packageName ||
        'Unassigned';
      const packageName = sub?.packagePrice?.packageName || c.subscribedPkg?.packageName || 'Unassigned';

      if (dataSource === 'expiring') {
        return {
          id: c.id,
          customerUniqueId: c.customerUniqueId || `CUST-${c.id}`,
          fullName,
          username: c.connectionUsers?.[0]?.username || '',
          phoneNumber: c.lead?.phoneNumber || '',
          organizationName: orgObj?.name || b?.name || 'Unassigned',
          branchName: b?.name || 'Unassigned',
          branchId: targetBranchId,
          planName,
          status: c.status || 'inactive',
          isTrial: Boolean(sub?.isTrial || String(c.status || '').toLowerCase() === 'trial'),
          isOnline: false,
          planStart: sub?.planStart ? new Date(sub.planStart).toISOString() : '',
          planEnd: planEnd ? planEnd.toISOString() : '',
          daysRemaining
        };
      }

      return {
        id: c.id,
        customerUniqueId: c.customerUniqueId || `CUST-${c.id}`,
        fullName,
        username: c.connectionUsers?.map((u) => u.username).join(', ') || '',
        phone: c.lead?.phoneNumber || '',
        email: c.lead?.email || '',
        address: [c.lead?.address, c.lead?.street, c.lead?.district].filter(Boolean).join(', ') || '',
        status: c.status || 'inactive',
        isFree: Boolean(c.isFree),
        isTrial: Boolean(sub?.isTrial || String(c.status || '').toLowerCase() === 'trial'),
        organizationName: orgObj?.name || b?.name || 'Unassigned',
        branchName: b?.name || 'Unassigned',
        branchId: targetBranchId,
        planName,
        packageName,
        planStart: sub?.planStart ? new Date(sub.planStart).toISOString() : '',
        planEnd: planEnd ? planEnd.toISOString() : '',
        daysRemaining,
        createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : ''
      };
    });
  }

  if (dataSource === 'invoices' || dataSource === 'collections') {
    const [branches, orders] = await Promise.all([
      prisma.branch.findMany({
        where: { ispId, isDeleted: false },
        select: { id: true, name: true, parentId: true }
      }),
      prisma.customerOrderManagement.findMany({
        where: {
          isDeleted: false,
          ...(dataSource === 'collections' ? { isActive: true } : {}),
          customer: { ispId, isDeleted: false, ...(customerBranchFilter || {}) }
        },
        include: {
          paymentMethod: { select: { name: true, code: true } },
          packagePrice: {
            select: {
              packageName: true,
              packagePlanDetails: { select: { planName: true } }
            }
          },
          customer: {
            select: {
              id: true,
              customerUniqueId: true,
              branchId: true,
              subBranchId: true,
              lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
              connectionUsers: { where: { isDeleted: false }, select: { username: true } }
            }
          }
        },
        orderBy: { orderDate: 'desc' },
        take: 3000
      })
    ]);

    const branchById = new Map(branches.map((b) => [b.id, b]));
    const firstOrderByCustomer = new Map();
    if (dataSource === 'collections') {
      const sortedAsc = [...orders].sort((a, b) => new Date(a.orderDate).getTime() - new Date(b.orderDate).getTime() || a.id - b.id);
      for (const o of sortedAsc) {
        if (!firstOrderByCustomer.has(o.customerId)) {
          firstOrderByCustomer.set(o.customerId, o.id);
        }
      }
    }

    return orders.map((o) => {
      const targetBranchId = o.customer?.subBranchId || o.customer?.branchId || null;
      const b = targetBranchId ? branchById.get(targetBranchId) : null;
      const orgId = b ? (b.parentId || b.id) : null;
      const orgObj = orgId ? branchById.get(orgId) : null;
      const customerName = o.customer?.lead
        ? [o.customer.lead.firstName, o.customer.lead.middleName, o.customer.lead.lastName].filter(Boolean).join(' ').trim()
        : `Customer #${o.customerId}`;
      const isCancelled = o.isActive === false || String(o.paymentId || '').toUpperCase() === 'CANCELLED';
      const isCredit = !o.isPaid && String(o.paymentId || '').toUpperCase().includes('CREDIT');
      const status = isCancelled
        ? 'CANCELLED'
        : o.isPaid
          ? 'PAID'
          : isCredit
            ? 'CREDIT'
            : (o.dueDate && new Date(o.dueDate) < now ? 'OVERDUE' : 'PENDING');

      return {
        id: o.id,
        invoiceNumber: o.invoiceId || `ORD-${o.id}`,
        orderDate: o.orderDate ? new Date(o.orderDate).toISOString() : '',
        dueDate: o.dueDate ? new Date(o.dueDate).toISOString() : '',
        customerUniqueId: o.customer?.customerUniqueId || `CUST-${o.customerId}`,
        customerName,
        username: o.customer?.connectionUsers?.[0]?.username || '',
        phone: o.customer?.lead?.phoneNumber || '',
        organizationName: orgObj?.name || b?.name || 'Unassigned',
        branchName: b?.name || 'Unassigned',
        branchId: targetBranchId,
        planName: o.packagePrice?.packagePlanDetails?.planName || '',
        packageName: o.packagePrice?.packageName || '',
        discountAmount: Number(o.discountAmount || 0),
        totalAmount: Number(o.totalAmount || 0),
        status,
        isPaid: Boolean(o.isPaid),
        paymentMode: o.paymentMethod?.name || o.paymentMethod?.code || o.paymentId || 'N/A',
        rechargeType: firstOrderByCustomer.get(o.customerId) === o.id ? 'NEW' : 'RENEW',
        accountingSynced: Boolean(o.accountingInvoiceId),
        accountingInvoiceId: o.accountingInvoiceId ? String(o.accountingInvoiceId) : '',
        remarks: o.remarks || ''
      };
    });
  }

  if (dataSource === 'wallet_transactions') {
    const rows = await prisma.walletTransaction.findMany({
      where: {
        ispId,
        ...(branchFilter?.branchId
          ? {
              OR: [
                { fromBranchId: branchFilter.branchId },
                { toBranchId: branchFilter.branchId }
              ]
            }
          : {})
      },
      orderBy: { createdAt: 'desc' },
      take: 2500
    });
    return rows.map((r) => ({
      id: r.id,
      createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : '',
      transactionType: r.transactionType,
      fromEntityType: r.fromEntityType,
      toEntityType: r.toEntityType,
      amount: Number(r.amount || 0),
      paymentMethod: r.paymentMethod || '',
      referenceNumber: r.referenceNumber || '',
      performedByName: r.performedByName || '',
      notes: r.notes || ''
    }));
  }

  if (dataSource === 'leads') {
    const rows = await prisma.lead.findMany({
      where: { ispId, isDeleted: false, ...(branchFilter || {}) },
      include: {
        branch: { select: { name: true } },
        assignedUser: { select: { name: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: 2500
    });
    return rows.map((l) => ({
      id: l.id,
      fullName: [l.firstName, l.middleName, l.lastName].filter(Boolean).join(' ').trim() || `Lead #${l.id}`,
      phone: l.phoneNumber || '',
      email: l.email || '',
      address: [l.address, l.street, l.district].filter(Boolean).join(', ') || '',
      status: l.status,
      source: l.source || '',
      branchId: l.branchId || null,
      branchName: l.branch?.name || 'N/A',
      assignedTo: l.assignedUser?.name || 'Unassigned',
      convertedToCustomer: Boolean(l.convertedToCustomer),
      createdAt: l.createdAt ? new Date(l.createdAt).toISOString() : ''
    }));
  }

  if (dataSource === 'tickets') {
    const rows = await prisma.ticket.findMany({
      where: { ispId, isDeleted: false, ...(branchFilter || {}) },
      include: {
        assignedTo: { select: { name: true } },
        customer: { select: { customerUniqueId: true } },
        branch: { select: { name: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: 2500
    });
    return rows.map((t) => ({
      id: t.id,
      ticketNumber: t.ticketNumber,
      title: t.title,
      status: t.status,
      priority: t.priority,
      category: t.category || '',
      customerUniqueId: t.customer?.customerUniqueId || 'N/A',
      branchId: t.branchId || null,
      branchName: t.branch?.name || 'N/A',
      assignedTo: t.assignedTo?.name || 'Unassigned',
      createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : '',
      resolvedAt: t.resolvedAt ? new Date(t.resolvedAt).toISOString() : ''
    }));
  }

  if (dataSource === 'tasks') {
    const rows = await prisma.task.findMany({
      where: { ispId, ...(branchFilter || {}) },
      include: {
        assignedTo: { select: { name: true } },
        createdBy: { select: { name: true } },
        customer: { select: { customerUniqueId: true } },
        branch: { select: { name: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: 2500
    });
    return rows.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      customerUniqueId: t.customer?.customerUniqueId || 'N/A',
      branchId: t.branchId || null,
      branchName: t.branch?.name || 'N/A',
      assignedTo: t.assignedTo?.name || 'Unassigned',
      createdBy: t.createdBy?.name || 'System',
      durationMinutes: t.totalDuration ? Math.round(t.totalDuration / 60) : 0,
      createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : ''
    }));
  }

  if (dataSource === 'bulk_inventory') {
    const rows = await prisma.bulkInventory.findMany({
      where: { ispId },
      orderBy: { name: 'asc' }
    });
    return rows.map((i) => ({
      id: i.id,
      name: i.name,
      unit: i.unit,
      totalQuantity: Number(i.totalQuantity || 0),
      availableQuantity: Number(i.availableQuantity || 0),
      assignedQuantity: Number(i.assignedQuantity || 0),
      usedQuantity: Number(i.usedQuantity || 0),
      updatedAt: i.updatedAt ? new Date(i.updatedAt).toISOString() : ''
    }));
  }

  if (dataSource === 'nas') {
    const rows = await prisma.nas.findMany({
      where: { ispId, isDeleted: false },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
    });
    return rows.map((n) => ({
      id: n.id,
      nasname: n.nasname,
      shortname: n.shortname || '',
      type: n.type || '',
      activeSessions: 0,
      isActive: Boolean(n.isActive),
      isDefault: Boolean(n.isDefault),
      createdAt: n.createdAt ? new Date(n.createdAt).toISOString() : ''
    }));
  }

  if (dataSource === 'olts') {
    const rows = await prisma.oLT.findMany({
      where: { ispId, isDeleted: false },
      orderBy: { name: 'asc' }
    });
    return rows.map((o) => ({
      id: o.id,
      name: o.name,
      ipAddress: o.ipAddress,
      vendor: o.vendor,
      model: o.model,
      status: o.status,
      totalPorts: Number(o.totalPorts || 0),
      usedPorts: Number(o.usedPorts || 0),
      availablePorts: Number(o.availablePorts || 0),
      activeSubscribers: Number(o.activeSubscribers || 0)
    }));
  }

  return [];
}

async function invokeDashboardHandler(handlerFn, baseReq, queryOverrides = {}) {
  return new Promise((resolve) => {
    const mockReq = {
      ...baseReq,
      query: { ...(baseReq.query || {}), ...queryOverrides }
    };
    const mockRes = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        resolve(payload?.data ?? payload ?? null);
      }
    };
    Promise.resolve(handlerFn(mockReq, mockRes, () => resolve(null))).catch(() => resolve(null));
  });
}

async function computeSelectedDashboardWidgets(req, widgetKeys = [], range = {}) {
  const keys = Array.isArray(widgetKeys) ? [...new Set(widgetKeys.map(String))] : [];
  if (keys.length === 0) return {};

  const need = (prefix) => keys.some((k) => k.startsWith(prefix));
  const dateQuery = {
    ...(range.startDate ? { from: range.startDate } : {}),
    ...(range.endDate ? { to: range.endDate } : {})
  };

  const [
    summaryData,
    revenueData,
    alertsData,
    operationsData,
    expiringData,
    customerData,
    financeData,
    nasData,
    systemData
  ] = await Promise.all([
    need('overview_kpis') ? invokeDashboardHandler(dashboardController.getDashboardSummary, req) : null,
    need('overview_monthly_revenue') ? invokeDashboardHandler(dashboardController.getRevenueOverview, req) : null,
    need('overview_alerts') ? invokeDashboardHandler(dashboardController.getSystemAlerts, req) : null,
    need('main_') ? invokeDashboardHandler(dashboardController.getOperationsDashboard, req, dateQuery) : null,
    need('expiring_') ? invokeDashboardHandler(dashboardController.getExpiringDashboard, req, { limit: 10 }) : null,
    need('customer_') ? invokeDashboardHandler(dashboardController.getCustomerDashboard, req) : null,
    need('finance_') ? invokeDashboardHandler(dashboardController.getFinanceDashboard, req, dateQuery) : null,
    need('nas_') ? invokeDashboardHandler(dashboardController.getNasDashboard, req) : null,
    need('system_') ? invokeDashboardHandler(dashboardController.getSystemInfo, req) : null
  ]);

  let ticketsTasksSummary = null;
  if (keys.includes('tickets_tasks_summary')) {
    const ispId = Number(req.ispId);
    const branchFilter = await getBranchFilter(req);
    const [openTickets, inProgressTickets, resolvedTickets, pendingTasks, completedTasks] = await Promise.all([
      req.prisma.ticket.count({ where: { ispId, isDeleted: false, status: 'OPEN', ...(branchFilter || {}) } }),
      req.prisma.ticket.count({ where: { ispId, isDeleted: false, status: 'IN_PROGRESS', ...(branchFilter || {}) } }),
      req.prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['RESOLVED', 'CLOSED'] }, ...(branchFilter || {}) } }),
      req.prisma.task.count({ where: { ispId, status: { in: ['PENDING', 'ASSIGNED', 'ACCEPTED', 'IN_PROGRESS'] }, ...(branchFilter || {}) } }),
      req.prisma.task.count({ where: { ispId, status: 'COMPLETED', ...(branchFilter || {}) } })
    ]);
    ticketsTasksSummary = { openTickets, inProgressTickets, resolvedTickets, pendingTasks, completedTasks };
  }

  const out = {};
  if (keys.includes('overview_kpis')) out.overview_kpis = summaryData;
  if (keys.includes('overview_monthly_revenue')) out.overview_monthly_revenue = revenueData;
  if (keys.includes('overview_alerts')) out.overview_alerts = alertsData;
  if (keys.includes('main_kpis')) out.main_kpis = operationsData?.kpis || null;
  if (keys.includes('main_org_report')) out.main_org_report = operationsData?.organizationReport || [];
  if (keys.includes('main_online_payments')) out.main_online_payments = operationsData?.onlinePayments || {};
  if (keys.includes('main_7day_trend')) out.main_7day_trend = operationsData?.last7Days || [];
  if (keys.includes('expiring_kpis')) out.expiring_kpis = expiringData?.kpis || null;
  if (keys.includes('customer_kpis')) out.customer_kpis = customerData?.kpis || null;
  if (keys.includes('customer_plan_distribution')) out.customer_plan_distribution = customerData?.planDistribution || [];
  if (keys.includes('customer_branch_breakdown')) out.customer_branch_breakdown = customerData?.branchBreakdown || [];
  if (keys.includes('finance_kpis')) out.finance_kpis = financeData?.kpis || null;
  if (keys.includes('finance_org_collection')) out.finance_org_collection = financeData?.orgCollection || [];
  if (keys.includes('finance_payment_methods')) out.finance_payment_methods = financeData?.byPaymentMethod || [];
  if (keys.includes('nas_status_summary')) out.nas_status_summary = nasData;
  if (keys.includes('tickets_tasks_summary')) out.tickets_tasks_summary = ticketsTasksSummary;
  if (keys.includes('system_health')) out.system_health = systemData;

  return out;
}

function serializeTemplate(row) {
  return {
    id: row.id,
    ispId: row.ispId,
    name: row.name,
    description: row.description || '',
    dataSource: row.dataSource,
    conditions: safeParseJson(row.conditionsJson, { logic: 'AND', rules: [] }),
    columns: safeParseJson(row.columnsJson, []),
    dashboardWidgets: safeParseJson(row.dashboardWidgetsJson, []),
    sortField: row.sortField || '',
    sortDirection: row.sortDirection || 'desc',
    isActive: Boolean(row.isActive),
    isVisibleToIsp: Boolean(row.isVisibleToIsp),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

async function getMetadata(req, res) {
  return res.json({
    success: true,
    data: {
      dataSources: Object.values(DATA_SOURCES_META),
      dashboardComponents: DASHBOARD_COMPONENTS_META,
      operators: OPERATORS_META
    }
  });
}

async function listTemplates(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const isSuperAdmin = Boolean(req.user?.isPlatformSuperAdmin);
    const targetIspId = isSuperAdmin && req.query.ispId ? Number(req.query.ispId) : Number(req.ispId);

    const rows = await req.prisma.customReportTemplate.findMany({
      where: {
        ispId: targetIspId,
        ...(isSuperAdmin ? {} : { isActive: true, isVisibleToIsp: true })
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }]
    });

    return res.json({
      success: true,
      data: rows.map(serializeTemplate)
    });
  } catch (err) {
    next(err);
  }
}

async function createTemplate(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({ error: 'Only Software Team Super Admin can create dynamic report templates.' });
    }
    await ensureFinanceSchemaOnce(req.prisma);

    const body = req.body || {};
    const name = String(body.name || '').trim();
    const dataSource = String(body.dataSource || '').trim();
    if (!name || !DATA_SOURCES_META[dataSource]) {
      return res.status(400).json({ error: 'Valid report name and dataSource are required.' });
    }

    const targetIspId = Number(body.ispId || req.ispId);
    const created = await req.prisma.customReportTemplate.create({
      data: {
        ispId: targetIspId,
        name,
        description: body.description ? String(body.description).trim() : null,
        dataSource,
        conditionsJson: JSON.stringify(body.conditions || { logic: 'AND', rules: [] }),
        columnsJson: JSON.stringify(Array.isArray(body.columns) ? body.columns : []),
        dashboardWidgetsJson: JSON.stringify(Array.isArray(body.dashboardWidgets) ? body.dashboardWidgets : []),
        sortField: body.sortField ? String(body.sortField).trim() : null,
        sortDirection: body.sortDirection === 'asc' ? 'asc' : 'desc',
        isActive: body.isActive !== undefined ? Boolean(body.isActive) : true,
        isVisibleToIsp: body.isVisibleToIsp !== undefined ? Boolean(body.isVisibleToIsp) : true,
        createdById: Number(req.user.id)
      }
    });

    await logAudit(req.prisma, req.user.id, 'CUSTOM_REPORT_TEMPLATE_CREATE', {
      templateId: created.id,
      name,
      dataSource,
      ispId: targetIspId
    }, req);

    return res.status(201).json({
      success: true,
      message: 'Dynamic report template saved.',
      data: serializeTemplate(created)
    });
  } catch (err) {
    next(err);
  }
}

async function updateTemplate(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({ error: 'Only Software Team Super Admin can edit dynamic report templates.' });
    }
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    const existing = await req.prisma.customReportTemplate.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Report template not found.' });

    const body = req.body || {};
    const dataSource = body.dataSource ? String(body.dataSource).trim() : existing.dataSource;
    if (!DATA_SOURCES_META[dataSource]) {
      return res.status(400).json({ error: 'Invalid dataSource.' });
    }

    const updated = await req.prisma.customReportTemplate.update({
      where: { id },
      data: {
        name: body.name !== undefined ? String(body.name).trim() : existing.name,
        description: body.description !== undefined ? (body.description ? String(body.description).trim() : null) : existing.description,
        dataSource,
        conditionsJson: body.conditions !== undefined ? JSON.stringify(body.conditions) : existing.conditionsJson,
        columnsJson: body.columns !== undefined ? JSON.stringify(body.columns) : existing.columnsJson,
        dashboardWidgetsJson: body.dashboardWidgets !== undefined ? JSON.stringify(body.dashboardWidgets) : existing.dashboardWidgetsJson,
        sortField: body.sortField !== undefined ? (body.sortField ? String(body.sortField).trim() : null) : existing.sortField,
        sortDirection: body.sortDirection !== undefined ? (body.sortDirection === 'asc' ? 'asc' : 'desc') : existing.sortDirection,
        isActive: body.isActive !== undefined ? Boolean(body.isActive) : existing.isActive,
        isVisibleToIsp: body.isVisibleToIsp !== undefined ? Boolean(body.isVisibleToIsp) : existing.isVisibleToIsp
      }
    });

    await logAudit(req.prisma, req.user.id, 'CUSTOM_REPORT_TEMPLATE_UPDATE', {
      templateId: updated.id,
      name: updated.name,
      dataSource: updated.dataSource
    }, req);

    return res.json({
      success: true,
      message: 'Dynamic report template updated.',
      data: serializeTemplate(updated)
    });
  } catch (err) {
    next(err);
  }
}

async function deleteTemplate(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({ error: 'Only Software Team Super Admin can delete dynamic report templates.' });
    }
    const id = Number(req.params.id);
    await req.prisma.customReportTemplate.delete({ where: { id } });
    return res.json({ success: true, message: 'Dynamic report template deleted.' });
  } catch (err) {
    next(err);
  }
}

function buildHeadersForSource(dataSource, requestedColumns = [], includePhone = true) {
  const sourceMeta = DATA_SOURCES_META[dataSource];
  if (!sourceMeta) return {};
  const fieldByKey = new Map(sourceMeta.fields.map((f) => [f.key, f]));
  const selectedKeys = Array.isArray(requestedColumns) && requestedColumns.length > 0
    ? requestedColumns.filter((k) => fieldByKey.has(k))
    : sourceMeta.fields.map((f) => f.key);

  const headers = {};
  for (const key of selectedKeys) {
    if (!includePhone && ['phone', 'phoneNumber', 'mobile', 'primaryMobile'].includes(key)) continue;
    headers[key] = fieldByKey.get(key).label;
  }
  return headers;
}

async function executeSpecAndRespond(req, res, spec, format = 'json') {
  const sourceMeta = DATA_SOURCES_META[spec.dataSource];
  if (!sourceMeta) {
    return res.status(400).json({ error: 'Unsupported report dataSource.' });
  }
  const fieldMetaMap = new Map(sourceMeta.fields.map((f) => [f.key, f]));

  const rawRows = await fetchSourceDataset(req, spec.dataSource);

  let filtered = applyDynamicConditions(rawRows, spec.conditions, fieldMetaMap);

  const search = String(req.query.search || spec.search || '').trim().toLowerCase();
  if (search) {
    filtered = filtered.filter((row) => Object.values(row).some((v) => String(v ?? '').toLowerCase().includes(search)));
  }

  const branchIdFilter = req.query.branchId && req.query.branchId !== 'ALL' ? Number(req.query.branchId) : null;
  if (branchIdFilter && Number.isFinite(branchIdFilter)) {
    filtered = filtered.filter((row) => !row.branchId || Number(row.branchId) === branchIdFilter);
  }

  if (spec.sortField && fieldMetaMap.has(spec.sortField)) {
    const dir = spec.sortDirection === 'asc' ? 1 : -1;
    const fType = fieldMetaMap.get(spec.sortField).type;
    filtered.sort((a, b) => {
      const va = a[spec.sortField];
      const vb = b[spec.sortField];
      if (fType === 'number') return (Number(va || 0) - Number(vb || 0)) * dir;
      if (fType === 'date') return (new Date(va || 0).getTime() - new Date(vb || 0).getTime()) * dir;
      return String(va || '').localeCompare(String(vb || '')) * dir;
    });
  }

  const includePhone = Boolean(req.user?.isPlatformSuperAdmin) ||
    ['super_admin', 'super admin', 'superadmin'].includes(String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase());

  const headers = buildHeadersForSource(spec.dataSource, spec.columns, includePhone);
  const activeKeys = Object.keys(headers);

  const projectedRows = filtered.map((row) => {
    const out = {};
    for (const k of activeKeys) {
      out[k] = row[k] ?? '';
    }
    return out;
  });

  const widgetsData = await computeSelectedDashboardWidgets(req, spec.dashboardWidgets, {
    startDate: req.query.startDate || '',
    endDate: req.query.endDate || ''
  });

  const cleanTitle = spec.name || `${sourceMeta.label} Report`;
  const cleanFile = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'dynamic_report';

  if (format === 'csv') {
    const isp = await getIspInfo(req);
    const csv = convertToCSV(withIspRows(projectedRows, headers, isp), headers);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${cleanFile}.csv"`);
    return res.send(csv);
  }
  if (format === 'excel' || format === 'xlsx') {
    const isp = await getIspInfo(req);
    return await sendExcelResponse(res, cleanFile, withIspRows(projectedRows, headers, isp), headers);
  }
  if (format === 'pdf') {
    const isp = await getIspInfo(req);
    return sendPDFResponse(res, cleanTitle, projectedRows, headers, isp);
  }

  return res.json({
    success: true,
    data: {
      name: cleanTitle,
      description: spec.description || '',
      dataSource: spec.dataSource,
      columns: activeKeys.map((k) => ({ key: k, label: headers[k] })),
      totalCount: projectedRows.length,
      rows: projectedRows.slice(0, 1000),
      widgetsData
    }
  });
}

async function executeAdHoc(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({ error: 'Only Software Team Super Admin can execute ad-hoc dynamic report builders.' });
    }
    const body = req.body || {};
    const format = String(req.query.format || body.format || 'json').toLowerCase();
    return await executeSpecAndRespond(req, res, {
      name: body.name || 'Live Dynamic Report Preview',
      description: body.description || '',
      dataSource: body.dataSource,
      conditions: body.conditions || { logic: 'AND', rules: [] },
      columns: Array.isArray(body.columns) ? body.columns : [],
      dashboardWidgets: Array.isArray(body.dashboardWidgets) ? body.dashboardWidgets : [],
      sortField: body.sortField || '',
      sortDirection: body.sortDirection || 'desc',
      search: body.search || ''
    }, format);
  } catch (err) {
    next(err);
  }
}

async function runTemplate(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    const tpl = await req.prisma.customReportTemplate.findUnique({ where: { id } });
    if (!tpl) return res.status(404).json({ error: 'Dynamic report template not found.' });

    const isSuperAdmin = Boolean(req.user?.isPlatformSuperAdmin);
    if (!isSuperAdmin && (Number(tpl.ispId) !== Number(req.ispId) || !tpl.isActive || !tpl.isVisibleToIsp)) {
      return res.status(403).json({ error: 'Access denied to this custom report.' });
    }

    const parsed = serializeTemplate(tpl);
    const format = String(req.query.format || 'json').toLowerCase();
    return await executeSpecAndRespond(req, res, parsed, format);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getMetadata,
  listTemplates,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  executeAdHoc,
  runTemplate
};
