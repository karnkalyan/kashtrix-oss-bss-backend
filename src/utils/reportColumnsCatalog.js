/**
 * Canonical catalog of all built-in report types, their export/table columns,
 * and in-page sections across report & dashboard pages.
 */

const REPORT_COLUMNS_CATALOG = {
  invoices: {
    label: 'Billing Invoices Report',
    columns: [
      { key: 'invoiceNumber', label: 'Billing Invoice No' },
      { key: 'orderId', label: 'Order ID' },
      { key: 'billingDate', label: 'Billing Date' },
      { key: 'dueDate', label: 'Due Date' },
      { key: 'organization', label: 'Organization' },
      { key: 'branch', label: 'Branch' },
      { key: 'reseller', label: 'Reseller' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'customerCode', label: 'Customer ID' },
      { key: 'username', label: 'Username' },
      { key: 'phone', label: 'Phone' },
      { key: 'address', label: 'Address' },
      { key: 'packageName', label: 'Plan / Package' },
      { key: 'discount', label: 'Discount (NPR)' },
      { key: 'amount', label: 'Amount (NPR)' },
      { key: 'status', label: 'Status' },
      { key: 'paymentMode', label: 'Payment Mode' },
      { key: 'accountingRef', label: 'Accounting Invoice' },
      { key: 'items', label: 'Line Items' },
      { key: 'remarks', label: 'Remarks' }
    ]
  },
  collections: {
    label: 'Collection & Recharge Report',
    columns: [
      { key: 'date', label: 'Created Date' },
      { key: 'customerName', label: 'Customer' },
      { key: 'username', label: 'Username' },
      { key: 'phone', label: 'Primary Mobile' },
      { key: 'address', label: 'Address' },
      { key: 'orgBranch', label: 'Organization / Branch' },
      { key: 'invoiceNo', label: 'Invoice / Receipt #' },
      { key: 'planName', label: 'Plan' },
      { key: 'packageName', label: 'Package' },
      { key: 'invoiceAmt', label: 'Invoice Amt (NPR)' },
      { key: 'discount', label: 'Discount (NPR)' },
      { key: 'paymentMode', label: 'Payment Mode' },
      { key: 'paymentStatus', label: 'Payment Status' },
      { key: 'type', label: 'Type (New/Renew)' },
      { key: 'newExpiry', label: 'New Expiry Date' },
      { key: 'accountSync', label: 'Account Sync' },
      { key: 'items', label: 'Itemized Details' },
      { key: 'remarks', label: 'Remarks' }
    ]
  },
  leads: {
    label: 'Leads Report',
    columns: [
      { key: 'id', label: 'Lead ID' },
      { key: 'firstName', label: 'First Name' },
      { key: 'middleName', label: 'Middle Name' },
      { key: 'lastName', label: 'Last Name' },
      { key: 'name', label: 'Name' },
      { key: 'phone', label: 'Phone' },
      { key: 'email', label: 'Email' },
      { key: 'status', label: 'Status' },
      { key: 'source', label: 'Source' },
      { key: 'branch', label: 'Branch' },
      { key: 'assignedTo', label: 'Assigned To' },
      { key: 'createdAt', label: 'Created Date' }
    ]
  },
  customers: {
    label: 'Customers Report',
    columns: [
      { key: 'id', label: 'Customer ID' },
      { key: 'firstName', label: 'First Name' },
      { key: 'middleName', label: 'Middle Name' },
      { key: 'lastName', label: 'Last Name' },
      { key: 'name', label: 'Name' },
      { key: 'username', label: 'Radius Username' },
      { key: 'phone', label: 'Phone' },
      { key: 'address', label: 'Address' },
      { key: 'email', label: 'Email' },
      { key: 'status', label: 'Status' },
      { key: 'branch', label: 'Branch' },
      { key: 'createdAt', label: 'Created Date' }
    ]
  },
  tasks: {
    label: 'Tasks & Work Orders Report',
    columns: [
      { key: 'id', label: 'Task ID' },
      { key: 'title', label: 'Title' },
      { key: 'status', label: 'Status' },
      { key: 'priority', label: 'Priority' },
      { key: 'assignedTo', label: 'Assigned To' },
      { key: 'createdBy', label: 'Created By' },
      { key: 'customer', label: 'Customer ID' },
      { key: 'branch', label: 'Branch' },
      { key: 'workingDuration', label: 'Working Time' },
      { key: 'totalDuration', label: 'Total Time' },
      { key: 'createdAt', label: 'Created Date' }
    ]
  },
  tickets: {
    label: 'Support Tickets Report',
    columns: [
      { key: 'ticketNumber', label: 'Ticket #' },
      { key: 'title', label: 'Title' },
      { key: 'status', label: 'Status' },
      { key: 'priority', label: 'Priority' },
      { key: 'category', label: 'Category' },
      { key: 'assignedTo', label: 'Assigned User' },
      { key: 'customer', label: 'Customer ID' },
      { key: 'branch', label: 'Branch' },
      { key: 'createdAt', label: 'Created At' },
      { key: 'resolvedAt', label: 'Resolved At' }
    ]
  },
  inventory: {
    label: 'Bulk Stock Inventory',
    columns: [
      { key: 'name', label: 'Item Name' },
      { key: 'unit', label: 'Unit' },
      { key: 'totalQuantity', label: 'Total Qty' },
      { key: 'availableQuantity', label: 'Available Qty' },
      { key: 'assignedQuantity', label: 'Assigned Qty' },
      { key: 'usedQuantity', label: 'Used Qty' }
    ]
  },
  drums: {
    label: 'Cable Drums Inventory',
    columns: [
      { key: 'serialNumber', label: 'Serial #' },
      { key: 'drumType', label: 'Drum Type' },
      { key: 'fiberType', label: 'Fiber Type' },
      { key: 'capacity', label: 'Capacity' },
      { key: 'totalLength', label: 'Total Length' },
      { key: 'assignedLength', label: 'Assigned Length' },
      { key: 'usedLength', label: 'Used Length' },
      { key: 'remainingLength', label: 'Remaining Length' },
      { key: 'status', label: 'Status' },
      { key: 'manufacturer', label: 'Manufacturer' }
    ]
  },
  users: {
    label: 'Productivity & User Performance',
    columns: [
      { key: 'name', label: 'User Name' },
      { key: 'email', label: 'Email Address' },
      { key: 'role', label: 'Role' },
      { key: 'tasksTotal', label: 'Total Tasks' },
      { key: 'tasksCompleted', label: 'Tasks Completed' },
      { key: 'tasksActive', label: 'Active Tasks' },
      { key: 'ticketsTotal', label: 'Total Tickets' },
      { key: 'ticketsResolved', label: 'Tickets Resolved' }
    ]
  },
  'user-activity': {
    label: 'User Activity Logs Report',
    columns: [
      { key: 'timestamp', label: 'Date & Time' },
      { key: 'userName', label: 'User Name' },
      { key: 'userEmail', label: 'Email' },
      { key: 'role', label: 'Role' },
      { key: 'branch', label: 'Branch' },
      { key: 'category', label: 'Category' },
      { key: 'action', label: 'Action' },
      { key: 'target', label: 'Target / Ref' },
      { key: 'amount', label: 'Amount (NPR)' },
      { key: 'details', label: 'Details' },
      { key: 'ip', label: 'IP Address' }
    ]
  },
  'full-settlements': {
    label: '100% First-Invoice Settlement Report',
    columns: [
      { key: 'settledAt', label: 'Settled Date & Time' },
      { key: 'invoiceNumber', label: 'Invoice #' },
      { key: 'orderId', label: 'Order ID' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'customerUniqueId', label: 'Customer ID' },
      { key: 'username', label: 'Username' },
      { key: 'phone', label: 'Phone' },
      { key: 'organization', label: 'Organization' },
      { key: 'branch', label: 'Branch' },
      { key: 'packageName', label: 'Package' },
      { key: 'previousAmount', label: 'Previous Amount (NPR)' },
      { key: 'settledAmount', label: 'Settled Amount (NPR)' },
      { key: 'items', label: 'Invoice Items' },
      { key: 'reason', label: 'Reason / Note' },
      { key: 'settledBy', label: 'Settled By' },
      { key: 'accountingSync', label: 'Accounting Sync' }
    ]
  },
  'wallet-transactions': {
    label: 'Wallet Transactions & Ledger Report',
    columns: [
      { key: 'dateTime', label: 'Date & Time' },
      { key: 'transactionType', label: 'Particulars' },
      { key: 'customer', label: 'Customer / Username' },
      { key: 'walletFlow', label: 'From -> To Wallet' },
      { key: 'creditAmount', label: 'Credit (+)' },
      { key: 'debitAmount', label: 'Debit (-)' },
      { key: 'balanceBefore', label: 'Balance Before' },
      { key: 'balanceAfter', label: 'Balance After' },
      { key: 'invoiceAmount', label: 'Invoice Amount' },
      { key: 'paymentSource', label: 'Payment / Source' },
      { key: 'referenceNumber', label: 'Reference No.' },
      { key: 'performedBy', label: 'Performed By' },
      { key: 'notes', label: 'Notes' }
    ]
  },
  branches: {
    label: 'Branch Performance Statistics',
    columns: [
      { key: 'name', label: 'Branch Name' },
      { key: 'code', label: 'Branch Code' },
      { key: 'customersCount', label: 'Active Customers' },
      { key: 'tasksCount', label: 'Total Tasks' },
      { key: 'tasksCompleted', label: 'Completed Tasks' },
      { key: 'ticketsCount', label: 'Total Tickets' },
      { key: 'ticketsClosed', label: 'Tickets Closed/Resolved' }
    ]
  },
  'yeastar-logs': {
    label: 'Yeastar PBX Sync Logs',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'operation', label: 'Operation' },
      { key: 'status', label: 'Status' },
      { key: 'message', label: 'Message' },
      { key: 'duration', label: 'Duration ms' },
      { key: 'createdAt', label: 'Created At' }
    ]
  },
  'asterisk-logs': {
    label: 'Asterisk VoIP Call Logs',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'caller', label: 'Caller' },
      { key: 'called', label: 'Called' },
      { key: 'direction', label: 'Direction' },
      { key: 'duration', label: 'Duration' },
      { key: 'status', label: 'Status' },
      { key: 'trunk', label: 'Trunk' },
      { key: 'startTime', label: 'Start Time' }
    ]
  },
  'sms-logs': {
    label: 'All SMS Delivery Logs',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'provider', label: 'Provider' },
      { key: 'recipient', label: 'Recipient Phone' },
      { key: 'fullName', label: 'Full Name' },
      { key: 'assignedTo', label: 'Assigned User' },
      { key: 'status', label: 'Status' },
      { key: 'message', label: 'Recipient Type' },
      { key: 'error', label: 'Error Message' },
      { key: 'createdAt', label: 'Created At' }
    ]
  },
  'external-payments': {
    label: 'External Payments Report',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'transactionCode', label: 'Transaction Code' },
      { key: 'referenceCode', label: 'Reference Code' },
      { key: 'orderId', label: 'Order ID' },
      { key: 'requestId', label: 'Request Lookup ID' },
      { key: 'username', label: 'Username' },
      { key: 'customerUniqueId', label: 'Customer ID' },
      { key: 'customerName', label: 'Customer Name' },
      { key: 'phone', label: 'Phone' },
      { key: 'address', label: 'Address' },
      { key: 'paymentMode', label: 'Payment Mode' },
      { key: 'packageDuration', label: 'Duration' },
      { key: 'amount', label: 'Amount (NPR)' },
      { key: 'status', label: 'Status' },
      { key: 'errorReason', label: 'Error / Reason' },
      { key: 'paidAt', label: 'Paid At' },
      { key: 'createdAt', label: 'Created At' }
    ]
  }
};

const PAGE_SECTIONS_CATALOG = {
  reports_invoices: {
    label: 'Billing Invoices Report Page (/reports/invoices)',
    items: [
      { key: 'summary', label: 'Summary KPI Cards' },
      { key: 'byOrgBranch', label: 'Organization & Branch Breakdown' },
      { key: 'byPaymentMode', label: 'Payment Mode Breakdown' },
      { key: 'byDate', label: 'Date-Wise Breakdown' },
      { key: 'table', label: 'Invoices Data Table' },
      { key: 'accountingLogs', label: 'Accounting API Logs Button' },
      { key: 'printInvoice', label: 'Print / Official Invoice Link' },
      { key: 'export', label: 'Export Buttons (Excel / CSV)' }
    ]
  },
  reports_collection: {
    label: 'Collection & Recharge Report Page (/reports/collection)',
    items: [
      { key: 'summary', label: 'Summary KPI Cards' },
      { key: 'byOrgBranch', label: 'Organization & Branch Breakdown' },
      { key: 'byPlanPackage', label: 'Plan & Package Breakdown' },
      { key: 'byPaymentMode', label: 'Payment Mode Breakdown' },
      { key: 'byDate', label: 'Date-Wise Breakdown' },
      { key: 'table', label: 'Collection Data Table' },
      { key: 'export', label: 'Export Buttons (Excel / CSV / PDF)' }
    ]
  },
  leads_reports: {
    label: 'Lead Reports Page (/leads/reports)',
    items: [
      { key: 'summary', label: 'Lead Summary KPI Cards' },
      { key: 'byStatus', label: 'Leads by Status Chart/List' },
      { key: 'bySource', label: 'Leads by Source Breakdown' },
      { key: 'byUser', label: 'Sales Rep Performance Table' },
      { key: 'recentLeads', label: 'Recent Leads Table' },
      { key: 'export', label: 'Export CSV Button' }
    ]
  },
  reports_custom: {
    label: 'Dynamic Custom Reports Page (/reports/custom)',
    items: [
      { key: 'dashboardWidgets', label: 'Live Dashboard Components Panel' },
      { key: 'dataTable', label: 'Report Result Table' },
      { key: 'export', label: 'Export Buttons (Excel / CSV / PDF)' }
    ]
  },
  dashboard_widgets: {
    label: 'Dashboard Pages & KPI Widgets',
    items: [
      { key: 'overview_kpis', label: 'Overview: Core Summary Cards' },
      { key: 'overview_revenue_chart', label: 'Overview: Revenue Overview Chart' },
      { key: 'overview_traffic_chart', label: 'Overview: Bandwidth Traffic Chart' },
      { key: 'overview_alerts', label: 'Overview: System Alerts Panel' },
      { key: 'main_kpis', label: 'Main & Today Dashboard: Customer/Collection KPIs' },
      { key: 'main_org_report', label: 'Main Dashboard: Organization Report Table' },
      { key: 'main_online_payments', label: 'Main & Today Dashboard: Online Payment Summary' },
      { key: 'main_7day_trend', label: 'Main & Today Dashboard: 7-Day Trend' },
      { key: 'finance_kpis', label: 'Finance Dashboard: Revenue & Balance KPIs' },
      { key: 'finance_org_collection', label: 'Finance Dashboard: Org Collection Table' },
      { key: 'finance_payment_methods', label: 'Finance Dashboard: Payment Method Breakdown' },
      { key: 'customer_kpis', label: 'Customer Dashboard: Active/Trial/Online KPIs' },
      { key: 'customer_plan_distribution', label: 'Customer Dashboard: Plan Distribution' },
      { key: 'customer_branch_breakdown', label: 'Customer Dashboard: Branch Breakdown' },
      { key: 'expiring_kpis', label: 'Expiring Dashboard: Expiry Bucket KPIs' },
      { key: 'expiring_table', label: 'Expiring Dashboard: Expiring Customer Table' },
      { key: 'nas_sessions', label: 'NAS Dashboard: NAS & Active Sessions' },
      { key: 'system_health', label: 'System Info: Server Runtime & Latency' }
    ]
  }
};

module.exports = {
  REPORT_COLUMNS_CATALOG,
  PAGE_SECTIONS_CATALOG
};
