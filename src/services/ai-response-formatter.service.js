function formatMoney(value, currency = 'NPR') {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return `${currency} 0.00`;
  return `${currency} ${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function customerNameFrom(customer) {
  if (!customer) return 'Unknown Customer';
  if (customer.fullName && String(customer.fullName).trim()) return String(customer.fullName).trim();
  const lead = customer.lead;
  if (lead) {
    const full = [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).map(s => String(s).trim()).join(' ').trim();
    if (full) return full;
  }
  return customer.customerUniqueId || `Customer #${customer.id || '—'}`;
}

function invoiceNumberOf(inv) {
  if (!inv) return '—';
  return inv.invoiceId || `INV-${String(inv.id).padStart(4, '0')}`;
}

function statusTone(status) {
  const s = String(status || '').toLowerCase();
  if (['paid', 'online', 'active', 'up', 'connected', 'resolved', 'completed', 'verified'].includes(s)) return 'success';
  if (['pending', 'in_progress', 'in progress', 'open', 'warning', 'unknown', 'partial'].includes(s)) return 'warning';
  if (['overdue', 'unpaid', 'offline', 'down', 'unreachable', 'failed', 'error', 'inactive', 'suspended', 'critical'].includes(s)) return 'danger';
  return 'default';
}

function invoiceRow(inv) {
  const isOverdue = !inv.isPaid && inv.packageEnd && new Date(inv.packageEnd) < new Date();
  const status = inv.isPaid ? 'Paid' : isOverdue ? 'Overdue' : 'Pending';
  return {
    invoiceNo: invoiceNumberOf(inv),
    customer: customerNameFrom(inv.customer),
    customerId: inv.customer?.customerUniqueId || (inv.customer?.id ? `#${inv.customer.id}` : '—'),
    plan: inv.packagePrice?.packageName || '—',
    orderDate: formatDate(inv.orderDate),
    validUntil: formatDate(inv.packageEnd),
    amount: formatMoney(inv.totalAmount),
    status,
    _statusTone: statusTone(status)
  };
}

function formatInvoices(operation, data = {}, message = '') {
  const invoices = Array.isArray(data.invoices) ? data.invoices : [];
  const msg = String(message || '').toLowerCase();
  const isLatestOnly =
    operation === 'getLatestInvoice' ||
    data.mode === 'latest' ||
    (/\b(latest|last|newest|most\s+recent)\b/.test(msg) && (!/\binvoices\b/.test(msg) || /\bonly\b|\bsingle\b|\bone\b/.test(msg)));

  if (isLatestOnly) {
    const latest = data.latestInvoice || invoices[0];
    if (!latest) {
      return {
        content: 'I checked your billing records, and there are no invoices generated yet.',
        widgets: []
      };
    }
    const row = invoiceRow(latest);
    const phone = latest.customer?.lead?.phoneNumber || '—';
    const email = latest.customer?.lead?.email || '—';
    return {
      content: `Here is the latest invoice: **${row.invoiceNo}** for **${row.customer}** (${row.customerId}) — **${row.amount}** (${row.status}), billed on **${row.orderDate}** for **${row.plan}**.`,
      widgets: [
        {
          type: 'detail',
          title: `Latest Invoice · ${row.invoiceNo}`,
          subtitle: `${row.customer} (${row.customerId})`,
          badge: { label: row.status, tone: row._statusTone },
          fields: [
            { label: 'Invoice Number', value: row.invoiceNo },
            { label: 'Amount', value: row.amount },
            { label: 'Customer', value: row.customer },
            { label: 'Customer ID', value: row.customerId },
            { label: 'Package / Plan', value: row.plan },
            { label: 'Payment Status', value: row.status },
            { label: 'Order Date', value: formatDateTime(latest.orderDate) },
            { label: 'Valid Until', value: row.validUntil },
            { label: 'Phone', value: phone },
            { label: 'Email', value: email }
          ]
        }
      ]
    };
  }

  const total = Number(data.total ?? invoices.length);
  const paid = Number(data.paid ?? 0);
  const pending = Number(data.pending ?? 0);
  const overdue = Number(data.overdue ?? 0);
  const amount = formatMoney(data.amount ?? 0);
  const filterLabel = data.filter ? `${data.filter} ` : '';

  const kpiWidget = {
    type: 'kpis',
    title: 'Billing Overview',
    items: [
      { label: 'Total Billed', value: amount, tone: 'info' },
      { label: 'Total Invoices', value: String(total), tone: 'default' },
      { label: 'Paid', value: String(paid), tone: 'success' },
      { label: 'Pending', value: String(pending), tone: pending > 0 ? 'warning' : 'default' },
      { label: 'Overdue', value: String(overdue), tone: overdue > 0 ? 'danger' : 'default' }
    ]
  };

  const widgets = [kpiWidget];
  if (invoices.length) {
    widgets.push({
      type: 'table',
      title: data.mode === 'summary' ? `Recent Invoices (Latest ${invoices.length})` : `${filterLabel ? filterLabel[0].toUpperCase() + filterLabel.slice(1) : ''}Invoices (${invoices.length} of ${total})`,
      columns: [
        { key: 'invoiceNo', label: 'Invoice' },
        { key: 'customer', label: 'Customer' },
        { key: 'plan', label: 'Package' },
        { key: 'orderDate', label: 'Date' },
        { key: 'amount', label: 'Amount', align: 'right' },
        { key: 'status', label: 'Status', type: 'badge' }
      ],
      rows: invoices.map(invoiceRow)
    });
  }

  const content = data.mode === 'summary'
    ? `Total billing till now is **${amount}** across **${total} invoice${total === 1 ? '' : 's'}** — **${paid} paid**, **${pending} pending**, and **${overdue} overdue**. Here is the billing summary and your most recent invoices:`
    : invoices.length
      ? `Here ${invoices.length === 1 ? 'is' : 'are'} the **${invoices.length} ${filterLabel}invoice${invoices.length === 1 ? '' : 's'}** (out of **${total} total**, **${amount}** billed overall):`
      : `I checked your billing records and found **0 ${filterLabel}invoices** (out of ${total} total, ${amount} billed).`;

  return { content, widgets };
}

function formatDeviceStatus(data = {}) {
  const s = data.summary || {};
  const devices = Array.isArray(data.devices) ? data.devices : [];
  const filter = data.filter || {};
  const filterParts = [filter.vendor, filter.status, filter.ip].filter(Boolean);

  const widgets = [
    {
      type: 'kpis',
      title: 'Network & Device Health',
      items: [
        { label: 'Managed Devices', value: String(s.managedTotal ?? devices.length), tone: 'info' },
        { label: 'Online', value: String(s.managedOnline ?? 0), tone: 'success' },
        { label: 'Offline', value: String(s.managedOffline ?? 0), tone: (s.managedOffline || 0) > 0 ? 'danger' : 'default' },
        { label: 'Unchecked / Unknown', value: String(s.managedUnknown ?? 0), tone: (s.managedUnknown || 0) > 0 ? 'warning' : 'default' },
        { label: 'TR-069 Routers', value: `${s.tr069Online ?? 0}/${s.tr069Total ?? 0} online`, tone: 'info' },
        { label: 'OLTs / NAS', value: `${s.oltTotal ?? 0} OLTs · ${s.nasTotal ?? 0} NAS`, tone: 'default' }
      ]
    }
  ];

  if (devices.length) {
    widgets.push({
      type: 'table',
      title: filterParts.length ? `Matching Devices (${filterParts.join(' · ')})` : `Managed Network Devices (${devices.length})`,
      columns: [
        { key: 'name', label: 'Device' },
        { key: 'typeVendor', label: 'Type / Vendor' },
        { key: 'host', label: 'IP / Host' },
        { key: 'protocol', label: 'Protocol' },
        { key: 'status', label: 'Status', type: 'badge' },
        { key: 'lastChecked', label: 'Last Checked' }
      ],
      rows: devices.map(d => {
        const st = String(d.status || 'unknown').toUpperCase();
        return {
          name: d.name || `Device #${d.id}`,
          typeVendor: [d.deviceType, d.vendor, d.model].filter(Boolean).join(' · ') || '—',
          host: d.host || '—',
          protocol: String(d.communicationMethod || d.managementProtocol || 'ssh').toUpperCase(),
          status: st,
          _statusTone: statusTone(st),
          lastChecked: d.lastCheckedAt ? formatDateTime(d.lastCheckedAt) : 'Not probed yet'
        };
      })
    });
  }

  const devicePreview = devices.length
    ? `\n\n${devices.slice(0, 12).map((d, i) => `${i + 1}. **${d.name || `Device #${d.id}`}** — \`${d.host || '—'}\` (${[d.deviceType, d.vendor].filter(Boolean).join(' · ') || 'Device'}) — **${String(d.status || 'unknown').toUpperCase()}**`).join('\n')}${devices.length > 12 ? `\n\n*Showing 12 of ${devices.length} devices in text; see the full table below.*` : ''}`
    : '';

  const headline = filterParts.length
    ? `Here are the **${devices.length} ${filterParts.join(' ')} device${devices.length === 1 ? '' : 's'}** currently in Device Management${filter.status === 'online' && s.tr069Online ? ` (plus **${s.tr069Online} online TR-069 customer routers**)` : ''}:${devicePreview}`
    : `Here is your live network device health snapshot: **${s.managedTotal ?? 0} managed network devices** (**${s.managedOnline ?? 0} online**, **${s.managedOffline ?? 0} offline**, **${s.managedUnknown ?? 0} unchecked**), **${s.tr069Online ?? 0}/${s.tr069Total ?? 0} TR-069 routers online**, **${s.oltTotal ?? 0} OLTs**, and **${s.nasTotal ?? 0} NAS servers**.${devicePreview}`;

  return { content: headline, widgets };
}

function formatTr069(operation, data = {}) {
  if (operation === 'getTr069DeviceDetail') {
    const d = data.device;
    if (!data.found || !d) {
      return { content: `I checked TR-069/ACS but couldn't find a router matching **${data.lookup?.serial || data.lookup?.id || 'that identifier'}**.`, widgets: [] };
    }
    const model = [d.manufacturer, d.modelName || d.productClass].filter(Boolean).join(' ') || 'Unknown Model';
    return {
      content: `TR-069 router **${d.serialNumber || `#${d.id}`}** (${model}) is currently **${d.status || 'unknown'}**${d.ipAddress ? ` at \`${d.ipAddress}\`` : ''}.`,
      widgets: [{
        type: 'detail',
        title: `TR-069 Router · ${d.serialNumber || `#${d.id}`}`,
        subtitle: model,
        badge: { label: String(d.status || 'unknown').toUpperCase(), tone: statusTone(d.status) },
        fields: [
          { label: 'Serial Number', value: d.serialNumber || '—' },
          { label: 'Status', value: String(d.status || 'unknown').toUpperCase() },
          { label: 'IP Address', value: d.ipAddress || '—' },
          { label: 'MAC Address', value: d.macAddress || '—' },
          { label: 'Firmware', value: d.firmwareVersion || '—' },
          { label: 'Last Contact', value: formatDateTime(d.lastContact) },
          { label: 'Customer', value: data.customer ? `${data.customer.fullName || data.customer.customerUniqueId} (${data.customer.customerUniqueId})` : 'Not linked' },
          { label: 'PPPoE Username', value: d.username || '—' }
        ]
      }]
    };
  }

  const devices = Array.isArray(data.devices) ? data.devices : [];
  const widgets = [{
    type: 'kpis',
    title: 'TR-069 / ACS Devices',
    items: [
      { label: 'Total Devices', value: String(data.total ?? devices.length), tone: 'info' },
      { label: 'Online', value: String(data.online ?? 0), tone: 'success' },
      { label: 'Offline', value: String(data.offline ?? 0), tone: (data.offline || 0) > 0 ? 'danger' : 'default' }
    ]
  }];

  if (devices.length) {
    widgets.push({
      type: 'table',
      title: operation === 'listTr069OnlineDevices' ? `Online TR-069 Devices (${devices.length})` : `TR-069 Devices (${devices.length})`,
      columns: [
        { key: 'serial', label: 'Serial Number' },
        { key: 'model', label: 'Model' },
        { key: 'ip', label: 'IP Address' },
        { key: 'status', label: 'Status', type: 'badge' },
        { key: 'lastContact', label: 'Last Contact' }
      ],
      rows: devices.map(d => ({
        serial: d.serialNumber || `#${d.id}`,
        model: [d.manufacturer, d.modelName].filter(Boolean).join(' ') || '—',
        ip: d.ipAddress || '—',
        status: String(d.status || 'unknown').toUpperCase(),
        _statusTone: statusTone(d.status),
        lastContact: formatDateTime(d.lastContact)
      }))
    });
  }

  return {
    content: `TR-069 currently shows **${data.online ?? 0} online** and **${data.offline ?? 0} offline** out of **${data.total ?? 0} total** customer routers.`,
    widgets
  };
}

function formatOltOrNasOrSplitter(operation, data = {}) {
  if (operation === 'getOltSummary') {
    const devices = Array.isArray(data.devices) ? data.devices : [];
    const widgets = [{
      type: 'kpis',
      title: 'OLT Infrastructure',
      items: [
        { label: 'Total OLTs', value: String(data.total ?? devices.length), tone: 'info' },
        { label: 'Online', value: String(data.online ?? 0), tone: 'success' },
        { label: 'Offline', value: String(data.offline ?? 0), tone: (data.offline || 0) > 0 ? 'danger' : 'default' }
      ]
    }];
    if (devices.length) {
      widgets.push({
        type: 'table',
        title: `OLT Nodes (${devices.length})`,
        columns: [
          { key: 'name', label: 'OLT Name' },
          { key: 'ip', label: 'IP Address' },
          { key: 'vendor', label: 'Vendor / Model' },
          { key: 'subscribers', label: 'Subscribers', align: 'right' },
          { key: 'status', label: 'Status', type: 'badge' }
        ],
        rows: devices.map(x => ({
          name: x.name || `OLT #${x.id}`,
          ip: x.ipAddress || '—',
          vendor: [x.vendor, x.model].filter(Boolean).join(' ') || '—',
          subscribers: `${x.activeSubscribers ?? 0}/${x.totalSubscribers ?? 0}`,
          status: String(x.status || 'unknown').toUpperCase(),
          _statusTone: statusTone(x.status)
        }))
      });
    }
    return { content: `You have **${data.total ?? 0} OLT${data.total === 1 ? '' : 's'}** configured — **${data.online ?? 0} online** and **${data.offline ?? 0} offline**.`, widgets };
  }

  if (operation === 'getNasSummary') {
    if (data.requestedIp) {
      if (!data.found || !data.device) {
        return { content: `No NAS record was found for IP **${data.requestedIp}**.`, widgets: [] };
      }
      const d = data.device;
      return {
        content: `NAS **${d.nasname || data.requestedIp}** (${d.shortname || 'no shortname'}) is **${d.isActive ? 'active' : 'inactive'}**${d.radiusNasId ? ` and synchronized with RADIUS (ID #${d.radiusNasId})` : ''}.`,
        widgets: [{
          type: 'detail',
          title: `NAS · ${d.nasname || data.requestedIp}`,
          subtitle: d.shortname || d.description || 'RADIUS Network Access Server',
          badge: { label: d.isActive ? 'ACTIVE' : 'INACTIVE', tone: d.isActive ? 'success' : 'danger' },
          fields: [
            { label: 'IP Address', value: d.nasname || data.requestedIp },
            { label: 'Shortname', value: d.shortname || '—' },
            { label: 'Type', value: d.type || 'other' },
            { label: 'RADIUS NAS ID', value: d.radiusNasId ? `#${d.radiusNasId}` : 'Not synced' },
            { label: 'Server', value: d.server || '—' },
            { label: 'Secret', value: '•••••••• (hidden)' }
          ]
        }]
      };
    }
    const devices = Array.isArray(data.devices) ? data.devices : [];
    const widgets = [{
      type: 'kpis',
      title: 'RADIUS NAS Summary',
      items: [
        { label: 'Total NAS', value: String(data.total ?? devices.length), tone: 'info' },
        { label: 'Online', value: String(data.online ?? 0), tone: 'success' },
        { label: 'Offline', value: String(data.offline ?? 0), tone: (data.offline || 0) > 0 ? 'danger' : 'default' }
      ]
    }];
    if (devices.length) {
      widgets.push({
        type: 'table',
        title: `NAS Devices (${devices.length})`,
        columns: [
          { key: 'name', label: 'Shortname' },
          { key: 'ip', label: 'IP Address' },
          { key: 'type', label: 'Type' },
          { key: 'status', label: 'Status', type: 'badge' }
        ],
        rows: devices.map(x => ({
          name: x.shortname || x.name || `NAS #${x.id}`,
          ip: x.nasname || x.ipAddress || '—',
          type: x.type || 'other',
          status: String(x.status || (x.isActive ? 'active' : 'inactive')).toUpperCase(),
          _statusTone: statusTone(x.status || (x.isActive ? 'active' : 'inactive'))
        }))
      });
    }
    return { content: `There are **${data.total ?? 0} NAS device${data.total === 1 ? '' : 's'}** configured (**${data.online ?? 0} online**, **${data.offline ?? 0} offline**).`, widgets };
  }

  // Splitters
  const devices = Array.isArray(data.devices) ? data.devices : [];
  const widgets = [{
    type: 'kpis',
    title: 'Optical Splitters',
    items: [
      { label: 'Total Splitters', value: String(data.total ?? devices.length), tone: 'info' },
      { label: 'Active', value: String(data.active ?? 0), tone: 'success' },
      { label: 'Inactive', value: String(data.inactive ?? 0), tone: (data.inactive || 0) > 0 ? 'warning' : 'default' }
    ]
  }];
  if (devices.length) {
    widgets.push({
      type: 'table',
      title: `Splitters (${devices.length})`,
      columns: [
        { key: 'name', label: 'Splitter' },
        { key: 'ratio', label: 'Ratio' },
        { key: 'ports', label: 'Ports Used', align: 'right' },
        { key: 'location', label: 'Location' },
        { key: 'status', label: 'Status', type: 'badge' }
      ],
      rows: devices.map(x => ({
        name: x.name || x.splitterId || `#${x.id}`,
        ratio: x.splitRatio || '—',
        ports: `${x.usedPorts ?? 0}/${x.portCount ?? 0}`,
        location: x.location || '—',
        status: String(x.status || (x.isActive ? 'active' : 'inactive')).toUpperCase(),
        _statusTone: statusTone(x.status || (x.isActive ? 'active' : 'inactive'))
      }))
    });
  }
  return { content: `I found **${data.total ?? 0} optical splitter${data.total === 1 ? '' : 's'}** (**${data.active ?? 0} active**, **${data.inactive ?? 0} inactive**).`, widgets };
}

function formatTickets(operation, data = {}) {
  if (operation === 'createTicket') {
    const t = data.ticket;
    if (!t) return { content: 'I could not create the ticket — please provide a title or issue summary.', widgets: [] };
    return {
      content: `Support ticket **${t.ticketNumber || `#${t.id}`}** has been created: **${t.title}** (${t.priority || 'MEDIUM'} priority).`,
      widgets: [{
        type: 'detail',
        title: `Ticket Created · ${t.ticketNumber || `#${t.id}`}`,
        subtitle: t.title,
        badge: { label: t.status || 'OPEN', tone: statusTone(t.status || 'OPEN') },
        fields: [
          { label: 'Ticket Number', value: t.ticketNumber || `#${t.id}` },
          { label: 'Priority', value: t.priority || 'MEDIUM' },
          { label: 'Status', value: t.status || 'OPEN' },
          { label: 'Customer', value: t.customer ? customerNameFrom(t.customer) : 'Not linked' },
          { label: 'Assigned To', value: t.assignedTo ? (t.assignedTo.name || t.assignedTo.email) : 'Unassigned' },
          { label: 'Created', value: formatDateTime(t.createdAt) }
        ]
      }]
    };
  }

  const tickets = Array.isArray(data.tickets) ? data.tickets : [];
  const widgets = [{
    type: 'kpis',
    title: 'Support Tickets',
    items: [
      { label: 'Total', value: String(data.total ?? tickets.length), tone: 'info' },
      { label: 'Open', value: String(data.open ?? 0), tone: (data.open || 0) > 0 ? 'warning' : 'default' },
      { label: 'In Progress', value: String(data.inProgress ?? 0), tone: 'info' },
      { label: 'Closed', value: String(data.closed ?? 0), tone: 'success' }
    ]
  }];
  if (tickets.length) {
    widgets.push({
      type: 'table',
      title: operation === 'listOpenTickets' ? `Open Tickets (${tickets.length})` : `Tickets (${tickets.length})`,
      columns: [
        { key: 'ticketNo', label: 'Ticket' },
        { key: 'title', label: 'Subject' },
        { key: 'customer', label: 'Customer' },
        { key: 'priority', label: 'Priority', type: 'badge' },
        { key: 'status', label: 'Status', type: 'badge' },
        { key: 'latestUpdate', label: 'Latest Comment / Update' }
      ],
      rows: tickets.map(t => ({
        ticketNo: t.ticketNumber || `#${t.id}`,
        title: t.title || 'Untitled',
        customer: t.customer ? customerNameFrom(t.customer) : (t.contactName || '—'),
        priority: String(t.priority || 'MEDIUM').toUpperCase(),
        status: String(t.status || 'OPEN').toUpperCase(),
        _statusTone: statusTone(t.status),
        latestUpdate: t.latestHumanComment
          ? `[${t.latestHumanComment.authorName}]: ${String(t.latestHumanComment.content || '').slice(0, 90)}`
          : (t.latestAiComment ? String(t.latestAiComment.content || '').slice(0, 90) : formatDate(t.updatedAt || t.createdAt))
      }))
    });
  }
  const focused = data.focusedTicket || (tickets.length === 1 ? tickets[0] : null);
  if (focused) {
    const humanNote = focused.latestHumanComment
      ? `\n\nLatest human/admin comment (${focused.latestHumanComment.authorName}): "${focused.latestHumanComment.content}"`
      : '';
    const aiNote = focused.latestAiComment
      ? `\nLatest NOC AI update: ${String(focused.latestAiComment.content || '').slice(0, 320)}`
      : '';
    return {
      content: `Ticket **${focused.ticketNumber || `#${focused.id}`}** (**${focused.status}**, ${focused.priority}): ${focused.title}.${humanNote}${aiNote}`,
      widgets
    };
  }
  const withHuman = tickets.filter(t => t.latestHumanComment).slice(0, 3);
  const humanSummary = withHuman.length
    ? `\n\nRecent human updates:\n${withHuman.map(t => `• **${t.ticketNumber}** (${t.latestHumanComment.authorName}): "${t.latestHumanComment.content}"`).join('\n')}`
    : '';
  return {
    content: `Ticket summary: **${data.total ?? 0} total** — **${data.open ?? 0} open**, **${data.inProgress ?? 0} in progress**, and **${data.closed ?? 0} closed**.${humanSummary}`,
    widgets
  };
}

function formatCustomers(operation, data = {}) {
  if (operation === 'getCustomerDetail' || operation === 'diagnoseCustomerInternet') {
    const c = data.customer;
    if (!data.found || !c) return { content: data.reason || 'I could not find that customer.', widgets: [] };
    const name = customerNameFrom(c);
    const fields = [
      { label: 'Customer ID', value: c.customerUniqueId || `#${c.id}` },
      { label: 'Name', value: name },
      { label: 'Status', value: String(c.status || 'unknown').toUpperCase() },
      { label: 'Phone', value: c.lead?.phoneNumber || '—' },
      { label: 'Email', value: c.lead?.email || '—' },
      { label: 'Active Logins', value: String((c.connectionUsers || []).filter(u => u.isActive).length) },
      { label: 'TR-069 Devices', value: String((data.tr069Devices || []).length) },
      { label: 'OLT', value: c.olt ? `${c.olt.name} (${c.olt.status})` : '—' }
    ];
    const widgets = [{
      type: 'detail',
      title: `${name} · ${c.customerUniqueId || `#${c.id}`}`,
      subtitle: operation === 'diagnoseCustomerInternet' ? 'Connection Diagnostic' : 'Customer Profile',
      badge: { label: String(c.status || 'unknown').toUpperCase(), tone: statusTone(c.status) },
      fields
    }];
    if (data.diagnostic) {
      const d = data.diagnostic;
      widgets.push({
        type: 'kpis',
        title: 'Health Checks',
        items: [
          { label: 'Account', value: d.accountActive ? 'Active' : 'Needs Attention', tone: d.accountActive ? 'success' : 'danger' },
          { label: 'RADIUS', value: d.radiusActive ? 'Active' : 'Inactive', tone: d.radiusActive ? 'success' : 'danger' },
          { label: 'Router (TR-069)', value: d.tr069Online ? 'Online' : 'Offline', tone: d.tr069Online ? 'success' : 'warning' },
          { label: 'OLT', value: d.oltOnline ? 'Online' : 'Offline', tone: d.oltOnline ? 'success' : 'danger' },
          { label: 'Splitter', value: d.splitterOnline ? 'Healthy' : 'Check', tone: d.splitterOnline ? 'success' : 'warning' }
        ]
      });
    }
    return {
      content: operation === 'diagnoseCustomerInternet'
        ? `I ran a live connection diagnostic for **${name}** (${c.customerUniqueId}). ${data.diagnostic?.recommendation || ''}`
        : `Here is the profile for **${name}** (${c.customerUniqueId}) — status is **${c.status || 'unknown'}**.`,
      widgets
    };
  }

  if (operation === 'listExpiringCustomers') {
    const customers = Array.isArray(data.customers) ? data.customers : [];
    const upcoming = Array.isArray(data.nearestUpcoming) ? data.nearestUpcoming : [];
    const days = data.daysWindow || 30;
    const widgets = [{
      type: 'kpis',
      title: data.alreadyExpiredOnly ? 'Expired Subscriptions' : `Expiring in Next ${days} Days`,
      items: [
        { label: 'Total Customers', value: String(data.totalCustomers ?? 0), tone: 'info' },
        { label: data.alreadyExpiredOnly ? 'Expired' : `Expiring (${days}d)`, value: String(customers.length), tone: customers.length > 0 ? 'warning' : 'success' }
      ]
    }];
    const tableSource = customers.length ? customers : upcoming;
    if (tableSource.length) {
      widgets.push({
        type: 'table',
        title: customers.length
          ? `${data.alreadyExpiredOnly ? 'Expired' : `Expiring Within ${days} Days`} (${customers.length})`
          : `Nearest Upcoming Expirations (Next ${tableSource.length})`,
        columns: [
          { key: 'id', label: 'Customer ID' },
          { key: 'name', label: 'Name' },
          { key: 'phone', label: 'Phone' },
          { key: 'plan', label: 'Package' },
          { key: 'expires', label: 'Expires On' },
          { key: 'daysLeft', label: 'Days Left', align: 'right' },
          { key: 'status', label: 'Status', type: 'badge' }
        ],
        rows: tableSource.map(c => ({
          id: c.customerUniqueId || `#${c.id}`,
          name: customerNameFrom(c),
          phone: c.lead?.phoneNumber || '—',
          plan: c.packageName || '—',
          expires: formatDate(c.packageEnd),
          daysLeft: c.daysLeft !== null && c.daysLeft !== undefined ? `${c.daysLeft}d` : '—',
          status: String(c.status || 'unknown').toUpperCase(),
          _statusTone: statusTone(c.status)
        }))
      });
    }
    const content = customers.length
      ? `There ${customers.length === 1 ? 'is' : 'are'} **${customers.length} customer${customers.length === 1 ? '' : 's'}** ${data.alreadyExpiredOnly ? 'with expired subscriptions' : `expiring in the next **${days} days**`}.`
      : `Good news — **no customers are expiring in the next ${days} days** (checked all **${data.totalCustomers ?? 0}** customers).${upcoming.length ? ` The nearest upcoming expiration is **${customerNameFrom(upcoming[0])}** (${upcoming[0].customerUniqueId}) on **${formatDate(upcoming[0].packageEnd)}** (${upcoming[0].daysLeft} days left).` : ''}`;
    return { content, widgets };
  }

  const customers = Array.isArray(data.customers) ? data.customers : [];
  const widgets = [];
  if (data.total !== undefined || data.active !== undefined) {
    widgets.push({
      type: 'kpis',
      title: 'Customer Summary',
      items: [
        { label: 'Total Customers', value: String(data.total ?? customers.length), tone: 'info' },
        ...(data.active !== undefined ? [{ label: 'Active', value: String(data.active), tone: 'success' }] : []),
        ...(data.inactive !== undefined ? [{ label: 'Inactive', value: String(data.inactive), tone: data.inactive > 0 ? 'warning' : 'default' }] : [])
      ]
    });
  }
  if (customers.length) {
    widgets.push({
      type: 'table',
      title: `Customers (${customers.length} of ${data.total ?? customers.length})`,
      columns: [
        { key: 'id', label: 'Customer ID' },
        { key: 'name', label: 'Name' },
        { key: 'phone', label: 'Phone' },
        { key: 'branch', label: 'Branch' },
        { key: 'status', label: 'Status', type: 'badge' }
      ],
      rows: customers.map(c => ({
        id: c.customerUniqueId || `#${c.id}`,
        name: customerNameFrom(c),
        phone: c.lead?.phoneNumber || '—',
        branch: c.branch?.name || '—',
        status: String(c.status || 'unknown').toUpperCase(),
        _statusTone: statusTone(c.status)
      }))
    });
  }
  return {
    content: customers.length
      ? `Here are **${customers.length} customer${customers.length === 1 ? '' : 's'}** (out of **${data.total ?? customers.length}** total):`
      : `Customer summary: **${data.total ?? 0} total** (**${data.active ?? 0} active**, **${data.inactive ?? 0} inactive**).`,
    widgets
  };
}

function formatServices(operation, data = {}) {
  const services = Array.isArray(data.services) ? data.services : [];
  const widgets = [{
    type: 'kpis',
    title: 'Services & Integrations',
    items: [
      { label: 'Configured', value: String(data.configured ?? services.length), tone: 'info' },
      { label: 'Active', value: String(data.active ?? 0), tone: 'success' },
      { label: 'Enabled', value: String(data.enabled ?? 0), tone: 'info' },
      { label: 'Catalog Total', value: String(data.catalogTotal ?? 0), tone: 'default' }
    ]
  }];
  if (services.length) {
    widgets.push({
      type: 'table',
      title: operation === 'listActiveServices' ? `Active Services (${services.length})` : `Configured Services (${services.length})`,
      columns: [
        { key: 'name', label: 'Service' },
        { key: 'category', label: 'Category' },
        { key: 'status', label: 'Status', type: 'badge' }
      ],
      rows: services.map(s => ({
        name: s.service?.name || s.service?.code || `Service #${s.id}`,
        category: s.service?.category || '—',
        status: s.isActive ? 'ACTIVE' : 'INACTIVE',
        _statusTone: s.isActive ? 'success' : 'warning'
      }))
    });
  }
  return {
    content: `You have **${data.active ?? 0} active** out of **${data.configured ?? 0} configured** services for this ISP.`,
    widgets
  };
}

function formatLeads(data = {}) {
  return {
    content: `CRM Leads snapshot: **${data.total ?? 0} total** — **${data.newLeads ?? 0} new**, **${data.contacted ?? 0} contacted**, **${data.qualified ?? 0} qualified**, and **${data.converted ?? 0} converted**.`,
    widgets: [{
      type: 'kpis',
      title: 'Lead Pipeline',
      items: [
        { label: 'Total Leads', value: String(data.total ?? 0), tone: 'info' },
        { label: 'New', value: String(data.newLeads ?? 0), tone: 'info' },
        { label: 'Contacted', value: String(data.contacted ?? 0), tone: 'warning' },
        { label: 'Qualified', value: String(data.qualified ?? 0), tone: 'success' },
        { label: 'Converted', value: String(data.converted ?? 0), tone: 'success' }
      ]
    }]
  };
}

function formatGenericData(operationName, data) {
  if (!data || typeof data !== 'object') {
    return { content: `Completed **${operationName || 'check'}** successfully.`, widgets: [] };
  }
  const primitives = [];
  const arrayEntries = [];
  const HIDDEN_META_KEYS = new Set(['note', 'found', 'ambiguous', 'ok', 'agentDialogue', 'workforceTrace', 'query', 'response', 'nestedOperation']);
  for (const [key, val] of Object.entries(data)) {
    if (val === null || val === undefined || HIDDEN_META_KEYS.has(key)) continue;
    if (Array.isArray(val)) {
      if (val.length) arrayEntries.push([key, val]);
    } else if (typeof val !== 'object') {
      const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
      primitives.push({ label, value: typeof val === 'number' ? val.toLocaleString() : String(val), tone: 'default' });
    }
  }
  const widgets = [];
  if (primitives.length) {
    widgets.push({ type: 'kpis', title: String(operationName || 'Summary').replace(/([a-z])([A-Z])/g, '$1 $2'), items: primitives.slice(0, 6) });
  }
  for (const [key, arr] of arrayEntries.slice(0, 1)) {
    const first = arr[0];
    if (first && typeof first === 'object') {
      const cols = Object.keys(first).filter(k => typeof first[k] !== 'object' || first[k] === null).slice(0, 6);
      if (cols.length) {
        widgets.push({
          type: 'table',
          title: `${key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase())} (${arr.length})`,
          columns: cols.map(c => ({ key: c, label: c.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, ch => ch.toUpperCase()) })),
          rows: arr.slice(0, 15).map(item => Object.fromEntries(cols.map(c => [c, item[c] === null || item[c] === undefined ? '—' : String(item[c])])))
        });
      }
    }
  }
  const summaryText = primitives.length
    ? `Here is what I found: ${primitives.slice(0, 5).map(p => `**${p.label}**: ${p.value}`).join(' · ')}.`
    : `Here are the verified results from **${operationName || 'your request'}**:`;
  return { content: summaryText, widgets };
}

function formatRevenueAnalytics(op, data = {}) {
  const periodLabel = data.periodLabel || (data.period === 'today' ? 'Today' : 'All-Time');
  const isFiltered = data.period && data.period !== 'all';
  const collected = Number(data.collectedRevenue ?? data.totalRevenue ?? 0);
  const paidInvoices = Number(data.paidInvoices ?? 0);
  const totalInvoices = Number(data.totalInvoices ?? 0);
  const rate = Number(data.collectionRatePct ?? 0);
  const allTime = Number(data.allTimeRevenue ?? collected);
  const allPaid = Number(data.allTimePaidInvoices ?? paidInvoices);

  const summary = isFiltered
    ? `**${periodLabel}** collected revenue is **${formatMoney(collected)}** from **${paidInvoices} paid invoice(s)** (${totalInvoices} total invoice(s), ${rate}% collection rate).${allTime !== collected ? ` *(All-time collected revenue: **${formatMoney(allTime)}** across **${allPaid}** settled invoices.)*` : ''}`
    : `All-time collected revenue is **${formatMoney(collected)}** across **${paidInvoices} paid invoice(s)** out of **${totalInvoices}** (**${rate}%** collection rate). Today's collected revenue: **${formatMoney(data.todayRevenue ?? 0)}** (**${data.todayPaidInvoices ?? 0}** paid invoices).`;

  return {
    content: summary,
    widgets: [{
      type: 'kpis',
      title: `${op === 'getCollectionSummary' ? 'Collection Summary' : 'Revenue Summary'} · ${periodLabel}`,
      items: [
        { label: `${periodLabel} Revenue`, value: formatMoney(collected), tone: collected > 0 ? 'success' : 'info' },
        { label: `${periodLabel} Paid Invoices`, value: `${paidInvoices}/${totalInvoices}`, tone: paidInvoices > 0 ? 'success' : 'default' },
        { label: 'Collection Rate', value: `${rate}%`, tone: rate >= 80 ? 'success' : 'warning' },
        { label: "Today's Revenue", value: formatMoney(data.todayRevenue ?? 0), tone: (data.todayRevenue || 0) > 0 ? 'success' : 'default' },
        { label: 'All-Time Revenue', value: formatMoney(allTime), tone: 'info' }
      ]
    }]
  };
}

function formatAiOperationResponse({ operation, message = '' }) {
  if (!operation) return null;
  const op = operation.operation;
  const data = operation.data || {};
  if (operation.error) {
    return { content: `I couldn't complete that check: ${operation.error}`, widgets: [] };
  }
  if (operation.approvalRequired) {
    return { content: operation.error || `This ${op || 'action'} requires staff approval before making changes.`, widgets: [] };
  }
  if (op === 'getRevenueSummary' || op === 'getCollectionSummary') {
    return formatRevenueAnalytics(op, data);
  }
  if (op === 'getInvoiceSummary' || op === 'listInvoices' || op === 'getLatestInvoice') {
    return formatInvoices(op, data, message);
  }
  if (op === 'runSshCommand' || op === 'runTelnetCommand') {
    const outs = Array.isArray(data.outputs) ? data.outputs : [];
    const hasCliError = Boolean(data.hasCliErrors) || outs.some(o => o.commandOk === false || o.cliError);
    const hasEmptyTable = Boolean(data.hasEmptyTable) || outs.some(o => o.emptyTable === true);
    const badgeLabel = !data.ok || hasCliError ? 'CLI ERROR' : hasEmptyTable ? '0 ROWS' : 'VERIFIED';
    const badgeTone = !data.ok || hasCliError ? 'danger' : hasEmptyTable ? 'warning' : 'success';
    const summaryText = !data.ok && !outs.length
      ? `${data.protocol || 'CLI'} connection to **${data.deviceName || data.host || 'target'}** (${data.host || 'N/A'}:${data.port || ''}) failed: ${data.error || 'Connection error'}.`
      : hasCliError
        ? `${data.protocol || 'CLI'} on **${data.deviceName || data.host}** (${data.host}:${data.port}) reported a command error: ${data.error || outs.find(o => o.cliError)?.cliError || 'Check command output below.'}`
        : hasEmptyTable
          ? `${data.protocol || 'CLI'} on **${data.deviceName || data.host}** (${data.host}:${data.port}) executed and returned **0 matching rows** (header only — requested item does not exist).`
          : `${data.protocol || 'CLI'} on **${data.deviceName || data.host}** (${data.host}:${data.port}) executed **${outs.length}** command(s) cleanly.`;
    const widgets = [
      {
        type: 'detail',
        title: `${data.protocol || 'SSH'} Session · ${data.deviceName || data.host || 'Device'}`,
        badge: { label: badgeLabel, tone: badgeTone },
        fields: [
          { label: 'Protocol', value: data.protocol || 'SSH' },
          { label: 'Host', value: data.host || '—' },
          { label: 'Port', value: String(data.port || 22) },
          { label: 'Device Name', value: data.deviceName || '—' },
          { label: 'Device Type', value: data.deviceType || '—' },
          ...(data.error ? [{ label: 'Error', value: data.error }] : [])
        ]
      }
    ];
    if (outs.length) {
      widgets.push({
        type: 'table',
        title: `Command Outputs (${outs.length})`,
        columns: [
          { key: 'command', label: 'Command' },
          { key: 'status', label: 'Status', type: 'badge' },
          { key: 'stdout', label: 'Output' },
          { key: 'stderr', label: 'Error / Note' }
        ],
        rows: outs.map(o => ({
          command: o.command || '—',
          status: o.commandOk === false ? 'FAILED' : o.emptyTable ? '0 ROWS' : 'OK',
          _statusTone: o.commandOk === false ? 'danger' : o.emptyTable ? 'warning' : 'success',
          stdout: o.stdout || '(empty)',
          stderr: o.cliError || o.stderr || (o.emptyTable ? 'No matching rows returned in table' : '—')
        }))
      });
    }
    return { content: summaryText, widgets };
  }
  if (op === 'runDiagnostic') {
    const ps = data.pingStats;
    const src = data.sourceDevice || {};
    const widgets = [];
    if (ps?.parsed) {
      widgets.push({
        type: 'kpis',
        title: `Live Ping · ${src.name || src.host || 'Device'} → ${data.targetIp || 'Target'}`,
        items: [
          { label: 'Status', value: ps.reachable ? 'REACHABLE' : 'UNREACHABLE', tone: ps.reachable ? 'success' : 'danger' },
          { label: 'Packets', value: `${ps.received}/${ps.transmitted}`, tone: ps.reachable ? 'success' : 'danger' },
          { label: 'Packet Loss', value: `${ps.packetLossPct}%`, tone: ps.packetLossPct === 0 ? 'success' : ps.packetLossPct < 100 ? 'warning' : 'danger' },
          { label: 'RTT (min/avg/max)', value: ps.rtt || '—', tone: 'info' }
        ]
      });
    }
    return { content: data.summary || 'Live diagnostic completed.', widgets };
  }
  if (op === 'getDeviceStatus') {
    return formatDeviceStatus(data);
  }
  if (op === 'getOntConnectedDevices') {
    if (!data.found) {
      return { content: data.note || `I couldn't find a matching customer or ONT for **${data.query || 'your request'}**.`, widgets: [] };
    }
    const clients = Array.isArray(data.clients) ? data.clients : [];
    const total = Number(data.totalClients ?? clients.length);
    const online = Number(data.onlineCount ?? clients.filter(c => c.active).length);
    const offline = Number(data.offlineCount ?? Math.max(0, total - online));
    const rx = data.rxPower !== null && data.rxPower !== undefined ? `${data.rxPower} dBm` : '—';
    const weakNote = data.weakSignalTicket?.ticketNumber
      ? `\n\n⚠️ **Optical Signal Warning & CEO-Approved Ticket:** RX Power is **${rx}** (${data.weakSignalStatus || 'WEAK'}). NOC AI obtained approval from **${data.weakSignalApproval?.approver || 'CEO AI Agent'}**${data.weakSignalApproval?.approvalId ? ` (#${data.weakSignalApproval.approvalId})` : ''} and automatically created & assigned Ticket **${data.weakSignalTicket.ticketNumber}** (${data.weakSignalTicket.status}).`
      : '';
    const widgets = [{
      type: 'kpis',
      title: `ONT Connected Clients · ${data.serialNumber || 'CPE'}`,
      items: [
        { label: 'Customer', value: data.customerName || '—', tone: 'info' },
        { label: 'Total Devices', value: String(total), tone: 'info' },
        { label: 'Online Now', value: String(online), tone: online > 0 ? 'success' : 'default' },
        { label: 'Offline / Leased', value: String(offline), tone: 'default' },
        { label: 'Optical RX Power', value: rx, tone: Number(data.rxPower) <= -27 ? 'danger' : 'success' }
      ]
    }];
    if (clients.length) {
      widgets.push({
        type: 'table',
        title: `Connected Client Inventory (${clients.length})`,
        columns: [
          { key: 'hostName', label: 'Hostname' },
          { key: 'macAddress', label: 'MAC Address' },
          { key: 'ipAddress', label: 'Assigned IP' },
          { key: 'state', label: 'State', type: 'badge' },
          { key: 'medium', label: 'Medium' }
        ],
        rows: clients.map(c => ({
          hostName: c.hostName || c.name || 'Unknown',
          macAddress: c.macAddress || c.mac || '—',
          ipAddress: c.ipAddress || c.ip || '—',
          state: c.active ? 'ONLINE' : 'OFFLINE',
          _statusTone: c.active ? 'success' : 'default',
          medium: c.interfaceType || c.type || '—'
        }))
      });
    }
    return {
      content: `**${data.customerName || 'Customer'}**'s ONT **${data.serialNumber}** (${data.modelName || 'CPE'}, IP: \`${data.ipAddress || 'N/A'}\`) has **${total} total connected/leased devices** — **${online} currently online** and **${offline} offline**.${weakNote}`,
      widgets
    };
  }
  if (op === 'getTr069Summary' || op === 'listTr069Devices' || op === 'listTr069OnlineDevices' || op === 'getTr069DeviceDetail') {
    return formatTr069(op, data);
  }
  if (op === 'getOltSummary' || op === 'getNasSummary' || op === 'getSplitterSummary') {
    return formatOltOrNasOrSplitter(op, data);
  }
  if (op === 'requestCeoEmailPermission') {
    return {
      content: data.message || `Permission request #${data.approvalId || ''} processed.`,
      widgets: [{
        type: 'detail',
        title: `CEO Governance · Approval #${data.approvalId || 'AUTO'}`,
        badge: { label: data.status || 'PENDING', tone: data.status === 'GRANTED_FROM_VAULT' ? 'success' : 'warning' },
        fields: [
          { label: 'Approver Email', value: data.approverEmail || 'System Settings Approver Email' },
          { label: 'Company Sender', value: data.companyEmail || 'SMTP' },
          { label: 'Email Dispatched', value: data.emailSent ? 'YES' : 'NO' },
          { label: 'Target Host', value: data.storedDeviceAccess?.host || '10.3.2.6' }
        ]
      }]
    };
  }
  if (op === 'verifyCeoEmailPermission') {
    return {
      content: data.checked
        ? `CEO AI checked mailbox **${data.mailbox}** for replies from **${data.approverExpected}**: verified **${data.verifiedCount || 0}** response(s) out of ${data.pendingCount || 0} pending request(s).`
        : `Could not verify email replies: ${data.error || 'IMAP check failed'}`,
      widgets: []
    };
  }
  if (op === 'applyGenieAcsMultiVendorAuth') {
    return {
      content: data.updated
        ? `Updated ACS \`cwmp.connectionRequestAuth\` to multi-vendor mode (\`${data.cwmpConnectionRequestAuth}\`) and enabled \`ConnectionRequestUsername\`/\`Password\` in \`inform\` provision (Approval #${data.verifiedApprovalId}).`
        : 'ACS config update did not complete.',
      widgets: []
    };
  }
  if (op === 'sendEmail') {
    const smtpRoute = data.smtpHost ? `${data.from || 'System SMTP'} (${data.smtpHost}:${data.smtpPort || ''})` : (data.from || 'System Settings SMTP');
    return {
      content: data.sent
        ? `Email **${data.subject}** has been sent successfully via System Settings SMTP (**${smtpRoute}**) to **${data.to}** (Message ID: \`${data.messageId || 'SMTP-OK'}\`).${data.answerPreview ? ` Response summary: ${data.answerPreview}` : ''}`
        : `Could not send email${data.to ? ` to **${data.to}**` : ''}: ${data.error || 'SMTP dispatch failed.'}`,
      widgets: [{
        type: 'detail',
        title: `Email Delivery · ${data.subject || 'SMTP Dispatch'}`,
        badge: { label: data.sent ? 'SENT' : 'FAILED', tone: data.sent ? 'success' : 'error' },
        fields: [
          { label: 'From (System Settings)', value: smtpRoute },
          { label: 'To', value: data.to || 'Missing recipient' },
          { label: 'Subject', value: data.subject || '—' },
          { label: 'Message ID', value: data.messageId || (data.error || '—') },
          { label: 'Included Answer', value: data.answerPreview || 'Dynamic Q&A response' }
        ]
      }]
    };
  }
  if (op === 'makeVoipCall') {
    const ok = Boolean(data.dialed || data.scheduled);
    return {
      content: data.scheduled
        ? `⏰ Scheduled real AI voice call to **${data.customerName ? `${data.customerName} (${data.destination})` : data.destination}** for **${data.scheduledForLocal}** (local time). Objective: _${data.aiObjective || 'collect feedback'}_.${Array.isArray(data.emailReportTo) && data.emailReportTo.length ? ` The call feedback report will be emailed automatically to **${data.emailReportTo.join(', ')}** once finished.` : ''}`
        : data.dialed
          ? (data.talkMode === 'ai'
            ? `📞 Calling **${data.customerName ? `${data.customerName} (${data.destination})` : data.destination}** from extension **${data.fromExtension}**. When the customer answers, the **AI voice agent will talk to them** about: _${data.aiObjective || 'service feedback'}_. I'll post the real result here${Array.isArray(data.emailReportTo) && data.emailReportTo.length ? ` and email **${data.emailReportTo.join(', ')}**` : ''} when the call ends.`
            : `Placing call to **${data.destination}** from your extension **${data.fromExtension}** via **${data.provider || 'ASTERISK'}** (${data.dialMethod === 'SIP_SOFTPHONE' ? 'SIP Softphone Dialer' : data.dialMethod || 'PBX'}). You will talk to the customer on the softphone.`)
          : `Could not dial **${data.destination || 'target'}**: ${data.error || 'Call initiation failed.'}`,
      widgets: [{
        type: 'detail',
        title: `VoIP Call · ${data.fromExtension || 'Ext'} → ${data.destination || '—'}`,
        badge: { label: ok ? (data.callState || (data.scheduled ? 'SCHEDULED' : 'CALLING')) : 'FAILED', tone: ok ? 'success' : 'danger' },
        fields: [
          { label: 'Default VoIP', value: data.provider || 'ASTERISK' },
          { label: 'Dial Method', value: data.dialMethod || 'SIP_SOFTPHONE' },
          { label: 'Caller Extension', value: data.fromExtension || '—' },
          { label: 'Destination', value: data.destination || '—' },
          ...(data.scheduledForLocal ? [{ label: 'Scheduled Time (Local)', value: data.scheduledForLocal }] : []),
          ...(Array.isArray(data.emailReportTo) && data.emailReportTo.length ? [{ label: 'Email Report To', value: data.emailReportTo.join(', ') }] : []),
          ...(data.pbxHost ? [{ label: 'PBX Host', value: data.pbxHost }] : []),
          ...(data.callId ? [{ label: 'Call ID', value: data.callId }] : []),
          ...(data.scheduleId ? [{ label: 'Schedule ID', value: data.scheduleId }] : [])
        ]
      }]
    };
  }
  if (op === 'getVoipExtensions') {
    const exts = Array.isArray(data.extensions) ? data.extensions : [];
    return {
      content: `Default VoIP is **${data.defaultProvider || 'ASTERISK'}**. Logged-in user extension: **${data.loggedInUserExtension || '1002'}** (${data.softphone?.registered ? 'Softphone Registered' : 'Softphone Offline'}). Found **${exts.length}** extensions.`,
      widgets: exts.length ? [{
        type: 'table',
        title: `Asterisk VoIP Extensions (${exts.length})`,
        columns: [
          { key: 'ext', label: 'Extension' },
          { key: 'name', label: 'Name' },
          { key: 'status', label: 'Status', type: 'badge' }
        ],
        rows: exts.slice(0, 20).map(e => ({
          ext: e.extensionNumber || e.extension || e.endpoint || '—',
          name: e.displayName || e.name || '—',
          status: e.registered || /online|avail|registered/i.test(String(e.status || '')) ? 'REGISTERED' : String(e.status || 'UNKNOWN').toUpperCase(),
          _statusTone: e.registered || /online|avail|registered/i.test(String(e.status || '')) ? 'success' : 'warning'
        }))
      }] : []
    };
  }
  if (op === 'getInventory') {
    const stockItems = Array.isArray(data.stockItems) ? data.stockItems : [];
    const widgets = [
      {
        type: 'kpis',
        title: 'Inventory Stock Summary',
        items: [
          { label: 'Total Stock', value: String(data.totalStock ?? stockItems.length), tone: 'info' },
          { label: 'Available / Unassigned', value: String(data.availableInStock ?? 0), tone: 'success' },
          { label: 'Customer Assigned', value: String(data.customerAssigned ?? 0), tone: 'default' },
          { label: 'Faulty', value: String(data.faulty ?? 0), tone: (data.faulty || 0) > 0 ? 'warning' : 'default' }
        ]
      }
    ];
    if (stockItems.length) {
      widgets.push({
        type: 'table',
        title: `Stock Items (${data.returnedCount ?? stockItems.length} of ${data.matchingTotal ?? stockItems.length})`,
        columns: [
          { key: 'brandModel', label: 'Model' },
          { key: 'type', label: 'Type' },
          { key: 'serialNumber', label: 'Serial Number' },
          { key: 'macAddress', label: 'MAC Address' },
          { key: 'location', label: 'Location' },
          { key: 'status', label: 'Status', type: 'badge' }
        ],
        rows: stockItems.slice(0, 50).map(item => ({
          brandModel: item.brandModel || '—',
          type: item.type || 'ONT',
          serialNumber: item.serialNumber || '—',
          macAddress: item.macAddress || '—',
          location: item.location || 'Head Office',
          status: String(item.status || 'IN_STOCK'),
          _statusTone: item.status === 'IN_STOCK' ? 'success' : item.status === 'FAULTY' ? 'danger' : 'info'
        }))
      });
    }
    return {
      content: `Found **${data.matchingTotal ?? stockItems.length}** matching inventory items (**${data.ontAvailable ?? data.availableInStock ?? 0} unassigned/IN_STOCK ONTs** out of **${data.totalStock ?? 0} total stock items**). Showing the first **${stockItems.length}** itemized devices with serial numbers and MAC addresses below.`,
      widgets
    };
  }
  if (op === 'investigateAcsServer') {
    const cohort = data.cohort || {};
    const genie = data.genieacsCheck || {};
    const ssh = data.sshCheck || {};
    return {
      content: data.summaryText || 'ACS & ONT cohort investigation finished.',
      widgets: [{
        type: 'kpis',
        title: `ACS & ${cohort.cohortFilter || 'ONT'} Cohort Diagnostic`,
        items: [
          { label: `${cohort.cohortFilter || 'Cohort'} Online`, value: `${cohort.cohortOnlineCount ?? 0}/${cohort.cohortTotal ?? 0}`, tone: (cohort.cohortOnlineCount || 0) > 0 ? 'info' : 'danger' },
          { label: 'ACS NBI', value: genie.tcpReachable ? 'REACHABLE' : 'UNREACHABLE', tone: genie.tcpReachable ? 'success' : 'danger' },
          { label: 'ACS SSH', value: ssh.executed ? 'CONNECTED' : (ssh.tcpReachable ? 'TCP OPEN' : 'UNREACHABLE'), tone: ssh.executed ? 'success' : 'warning' }
        ]
      }]
    };
  }
  if (op === 'resolveCustomerIssue') {
    const t = data.escalationTicket;
    const humanNote = data.latestHumanComment ? `\n\nLatest human/admin comment (${data.latestHumanComment.authorName}): "${data.latestHumanComment.content}"` : '';
    const acsNote = data.acsInvestigation?.summaryText ? `\n\n${data.acsInvestigation.summaryText}` : '';
    return {
      content: `Issue check for **${data.customer?.fullName || 'Customer'}** — **${data.actionTaken || 'DIAGNOSED'}**${t?.ticketNumber ? ` (Ticket **${t.ticketNumber}**, ${t.status})` : ''}.${humanNote}${acsNote}`,
      widgets: t ? [{
        type: 'detail',
        title: `Ticket · ${t.ticketNumber}`,
        badge: { label: t.status || 'IN_PROGRESS', tone: statusTone(t.status) },
        fields: [
          { label: 'Action Taken', value: data.actionTaken || 'DIAGNOSED' },
          { label: 'Approval', value: data.ticketApproval?.approvalId ? `#${data.ticketApproval.approvalId}${data.ticketApproval.reused ? ' (Reused)' : ''}` : 'N/A' },
          { label: 'ONT Serial', value: data.primaryOnt?.serialNumber || 'Unlinked' },
          { label: 'ONT Status', value: String(data.primaryOnt?.status || 'UNKNOWN').toUpperCase() }
        ]
      }] : []
    };
  }
  if (op === 'getTicketSummary' || op === 'listTickets' || op === 'listOpenTickets' || op === 'createTicket') {
    return formatTickets(op, data);
  }
  if (op === 'listCustomers' || op === 'listExpiringCustomers' || op === 'getCustomerDetail' || op === 'getCustomerSummary' || op === 'diagnoseCustomerInternet') {
    return formatCustomers(op, data);
  }
  if (op === 'getServiceSummary' || op === 'listServices' || op === 'listActiveServices') {
    return formatServices(op, data);
  }
  if (op === 'getLeadSummary') {
    return formatLeads(data);
  }
  if (op === 'syncTr069') {
    const v = data.verification || {};
    return {
      content: `TR-069 synchronization finished. Verified **${v.online ?? 0} online** and **${v.offline ?? 0} offline** out of **${v.total ?? 0}** routers.`,
      widgets: [{
        type: 'kpis',
        title: 'TR-069 Sync Verification',
        items: [
          { label: 'Total', value: String(v.total ?? 0), tone: 'info' },
          { label: 'Online', value: String(v.online ?? 0), tone: 'success' },
          { label: 'Offline', value: String(v.offline ?? 0), tone: (v.offline || 0) > 0 ? 'danger' : 'default' }
        ]
      }]
    };
  }
  if (op === 'resyncNas') {
    const v = data.verification || {};
    return {
      content: `NAS resynchronization completed. Verified **${v.total ?? 0} NAS** (**${v.online ?? 0} online**, **${v.offline ?? 0} offline**).`,
      widgets: [{
        type: 'kpis',
        title: 'NAS Resync Verification',
        items: [
          { label: 'Total NAS', value: String(v.total ?? 0), tone: 'info' },
          { label: 'Online', value: String(v.online ?? 0), tone: 'success' },
          { label: 'Offline', value: String(v.offline ?? 0), tone: (v.offline || 0) > 0 ? 'danger' : 'default' }
        ]
      }]
    };
  }
  if (op === 'getTr069WifiDetails') {
    if (!data.found) return { content: data.reason || `I couldn't find Wi-Fi details for ${data.serialNumber || 'that router'}.`, widgets: [] };
    const rows = Array.isArray(data.wifi) ? data.wifi : [];
    return {
      content: `Wi-Fi settings for **${data.device?.serialNumber}** (${data.device?.status || 'unknown'}):`,
      widgets: rows.length ? [{
        type: 'table',
        title: `Wi-Fi SSIDs (${rows.length})`,
        columns: [
          { key: 'ssidIndex', label: 'SSID #' },
          { key: 'ssidName', label: 'Network Name' },
          { key: 'password', label: 'Password' },
          { key: 'synced', label: 'Last Synced' }
        ],
        rows: rows.map(r => ({
          ssidIndex: `SSID ${r.ssidIndex}`,
          ssidName: r.ssidName || '—',
          password: r.passwordConfigured ? 'Configured' : 'Not stored',
          synced: formatDateTime(r.lastSyncedAt)
        }))
      }] : []
    };
  }
  if (op === 'updateTr069WifiSsid') {
    return {
      content: `Wi-Fi SSID #${data.ssidIndex || 1} on **${data.serialNumber}** has been queued to update to **${data.ssidName}** via ACS.`,
      widgets: [{
        type: 'detail',
        title: `Wi-Fi Update Queued · ${data.serialNumber}`,
        badge: { label: 'QUEUED', tone: 'info' },
        fields: [
          { label: 'Device Serial', value: data.serialNumber || '—' },
          { label: 'SSID Index', value: String(data.ssidIndex || 1) },
          { label: 'New SSID Name', value: data.ssidName || '—' },
          ...(data.oldSsidName ? [{ label: 'Previous SSID', value: data.oldSsidName }] : [])
        ]
      }]
    };
  }
  return formatGenericData(op, data);
}

module.exports = { formatAiOperationResponse };
