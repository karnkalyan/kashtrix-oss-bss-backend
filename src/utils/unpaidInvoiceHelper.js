async function getUnpaidCreditOrders(prisma, customerId) {
  if (!customerId) return [];
  return prisma.customerOrderManagement.findMany({
    where: {
      customerId: Number(customerId),
      isPaid: false,
      isDeleted: false,
      isActive: true,
      totalAmount: { gt: 0 }
    },
    orderBy: { createdAt: 'asc' },
    include: {
      items: true,
      packagePrice: {
        select: {
          id: true,
          packageName: true,
          packageDuration: true,
          packagePlanDetails: { select: { planName: true } }
        }
      }
    }
  });
}

function formatUnpaidOrdersSummary(unpaidOrders) {
  const list = Array.isArray(unpaidOrders) ? unpaidOrders : [];
  const unpaidTotal = Math.round(
    list.reduce((sum, o) => sum + Number(o.totalAmount || 0), 0) * 100
  ) / 100;

  const unpaidInvoices = list.map((o) => {
    const planLabel = o.packagePrice
      ? `${o.packagePrice.packagePlanDetails?.planName || o.packagePrice.packageName}${o.packagePrice.packageDuration ? ` (${o.packagePrice.packageDuration})` : ''}`
      : null;
    const itemNames = Array.isArray(o.items) ? o.items.map((i) => i.itemName).filter(Boolean) : [];
    const label = planLabel
      ? `Unpaid Invoice #${o.invoiceId || o.id} - ${planLabel}${itemNames.length > 1 ? ` + ${itemNames.length - 1} item(s)` : ''}`
      : `Unpaid Invoice #${o.invoiceId || o.id}${itemNames.length > 0 ? ` (${itemNames.slice(0, 2).join(', ')})` : ''}`;

    return {
      invoice_id: o.id,
      invoice_number: o.invoiceId || `INV-${o.id}`,
      order_date: o.orderDate ? new Date(o.orderDate).toISOString().slice(0, 10) : null,
      package_id: o.package || null,
      package_name: planLabel,
      label,
      amount: Math.round(Number(o.totalAmount || 0) * 100) / 100,
      items: (o.items || []).map((it) => ({
        name: it.itemName,
        amount: Math.round(Number(it.itemPrice || 0) * 100) / 100
      }))
    };
  });

  const unpaidPackages =
    unpaidInvoices.length === 1
      ? [
          {
            package_id: unpaidInvoices[0].package_id,
            invoice_id: unpaidInvoices[0].invoice_id,
            name: unpaidInvoices[0].label,
            duration: 'Unpaid Invoice',
            amount: unpaidInvoices[0].amount
          }
        ]
      : unpaidInvoices.length > 1
        ? [
            {
              package_id: null,
              invoice_id: null,
              invoice_ids: unpaidInvoices.map((u) => u.invoice_id),
              name: `Pay All Unpaid Invoices (${unpaidInvoices.map((u) => `#${u.invoice_number}`).join(', ')})`,
              duration: `${unpaidInvoices.length} Unpaid Invoices`,
              amount: unpaidTotal
            },
            ...unpaidInvoices.map((u) => ({
              package_id: u.package_id,
              invoice_id: u.invoice_id,
              name: u.label,
              duration: 'Unpaid Invoice',
              amount: u.amount
            }))
          ]
        : [];

  return {
    unpaidTotal,
    unpaidInvoices,
    unpaidPackages
  };
}

async function resolveGatewayDueContext({
  prisma,
  customer,
  subscription,
  packagePrice,
  aggregatedItems,
  requestedPackageId,
  requestedInvoiceId = null
}) {
  const unpaidOrders = await getUnpaidCreditOrders(prisma, customer?.id);
  if (unpaidOrders.length === 0) {
    return {
      totalAmount: Math.round(Number(packagePrice || 0) * 100) / 100,
      aggregatedItems,
      unpaidOrderIds: [],
      unpaidOrders: [],
      unpaidInvoices: [],
      unpaidPackages: [],
      payOnlyInvoices: false
    };
  }

  // If a specific unpaid invoice_id was chosen, settle that one; otherwise settle all pending unpaid invoices first
  const targetUnpaidOrders = requestedInvoiceId
    ? unpaidOrders.filter((o) => Number(o.id) === Number(requestedInvoiceId))
    : unpaidOrders;
  const activeOrders = targetUnpaidOrders.length > 0 ? targetUnpaidOrders : unpaidOrders;

  const { unpaidTotal, unpaidInvoices, unpaidPackages } = formatUnpaidOrdersSummary(activeOrders);
  const unpaidItems = activeOrders.flatMap((o) => {
    if (Array.isArray(o.items) && o.items.length > 0) {
      return o.items.map((it) => ({
        type: 'oneTime',
        name: `${it.itemName} (Inv #${o.invoiceId || o.id})`,
        amount: Number(it.itemPrice || 0),
        referenceId: it.referenceId || null
      }));
    }
    return [
      {
        type: 'oneTime',
        name: `Unpaid Invoice #${o.invoiceId || o.id}`,
        amount: Number(o.totalAmount || 0),
        referenceId: null
      }
    ];
  });

  // ALWAYS prioritize paying existing unpaid invoice(s) first before any new recharge!
  return {
    totalAmount: unpaidTotal,
    aggregatedItems: unpaidItems,
    unpaidOrderIds: activeOrders.map((o) => o.id),
    unpaidOrders: activeOrders,
    unpaidInvoices,
    unpaidPackages,
    payOnlyInvoices: true
  };
}

async function markUnpaidCreditOrdersPaid(tx, unpaidOrderIds, paymentCode, paymentMethodId = null) {
  if (!Array.isArray(unpaidOrderIds) || unpaidOrderIds.length === 0) return;
  await tx.customerOrderManagement.updateMany({
    where: { id: { in: unpaidOrderIds.map(Number) }, isPaid: false },
    data: {
      isPaid: true,
      paymentId: paymentCode,
      ...(paymentMethodId ? { paymentMethodId: Number(paymentMethodId) } : {}),
      updatedAt: new Date()
    }
  });
}

module.exports = {
  getUnpaidCreditOrders,
  formatUnpaidOrdersSummary,
  resolveGatewayDueContext,
  markUnpaidCreditOrdersPaid
};
