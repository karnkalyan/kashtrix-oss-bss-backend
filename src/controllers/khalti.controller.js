const axios = require('axios');
const { getDeductibleRenewalBase, computeExpiryFromBase } = require('../services/subscription.service');
const { syncOrderToAccounting } = require('../services/accountingInvoice.service');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { applyDynamicDropWireCharges } = require('../utils/dropWireHelper');
const { resolveGatewayDueContext, markUnpaidCreditOrdersPaid } = require('../utils/unpaidInvoiceHelper');
const { getAllowedPlanIdsForCustomer, fetchPlanPackagesForCustomer } = require('../utils/gatewayPackagesHelper');
const { allocateNextBranchInvoiceNumber } = require('../utils/invoiceNumberHelper');

async function getKhaltiConfig(prisma, ispId) {
  let secretKey = process.env.KHALTI_SECRET_KEY || '';
  let env = process.env.KHALTI_ENV || 'production';
  let websiteUrl = process.env.FRONTEND_URL || process.env.APP_URL || 'http://localhost:3000';

  try {
    const service = await prisma.iSPService.findFirst({
      where: {
        ispId: Number(ispId),
        isDeleted: false,
        isEnabled: true,
        service: { code: 'KHALTI' }
      },
      include: { credentials: true }
    });
    if (service?.credentials?.length) {
      for (const cred of service.credentials) {
        const k = String(cred.key || '').toLowerCase();
        if (k.includes('secret') && cred.value) secretKey = cred.value;
        if ((k === 'env' || k === 'environment' || k === 'mode') && cred.value) env = cred.value;
        if (k.includes('website') && cred.value) websiteUrl = cred.value;
      }
    }
  } catch {}

  const isSandbox = ['sandbox', 'test', 'dev', 'uat'].includes(String(env).toLowerCase());
  const baseUrl = isSandbox ? 'https://dev.khalti.com/api/v2' : 'https://khalti.com/api/v2';
  return { secretKey, baseUrl, websiteUrl, isSandbox };
}

async function resolveCustomerPackageForKhalti(prisma, req, customerId, packageId, lookupIdentifier = null) {
  let whereClause;
  const resolvedId = Number(customerId || req.user?.customerId);
  if (lookupIdentifier && !resolvedId) {
    const clean = String(lookupIdentifier).trim();
    const numericId = Number(clean);
    const orConditions = [
      { customerUniqueId: clean },
      { connectionUsers: { some: { username: clean, isDeleted: false } } },
      { lead: { phoneNumber: clean } },
      { lead: { email: clean } },
      { portalUser: { email: clean } }
    ];
    if (!Number.isNaN(numericId) && String(numericId) === clean) {
      orConditions.push({ id: numericId });
    }
    whereClause = {
      ispId: Number(req.ispId),
      isDeleted: false,
      OR: orConditions
    };
  } else {
    whereClause = {
      id: resolvedId,
      ispId: Number(req.ispId),
      isDeleted: false
    };
  }

  const pkgSelect = {
    id: true,
    packageName: true,
    price: true,
    initialTotalWithTax: true,
    renewAmountWithTax: true,
    packageDuration: true,
    referenceId: true,
    planId: true,
    packagePlanDetails: {
      select: { id: true, planName: true, upgradePlanIds: true }
    },
    oneTimeCharges: {
      where: { isDeleted: false },
      select: { id: true, name: true, amount: true, referenceId: true, isRenewal: true, isDropWireDynamic: true, isTaxable: true }
    }
  };

  const customer = await prisma.customer.findFirst({
    where: whereClause,
    include: {
      lead: true,
      portalUser: { select: { email: true } },
      connectionUsers: { where: { isDeleted: false }, select: { username: true } },
      customerSubscriptions: {
        where: { isActive: true },
        orderBy: { createdAt: 'desc' },
        take: 1
      },
      subscribedPkg: { select: pkgSelect },
      packagePrice: { select: pkgSelect }
    }
  });

  if (!customer) throw Object.assign(new Error('Customer not found'), { statusCode: 404 });
  let pkg = customer.subscribedPkg || customer.packagePrice;
  if (!pkg) throw Object.assign(new Error('Customer has no subscribed package'), { statusCode: 404 });

  const originalPkg = pkg;
  const rawUpgradePlanIds = originalPkg.packagePlanDetails?.upgradePlanIds;
  const upgradePlanIds = Array.isArray(rawUpgradePlanIds)
    ? rawUpgradePlanIds.map(Number).filter(id => Number.isInteger(id) && id > 0 && id !== originalPkg.planId)
    : [];
  const allowedPlanIds = getAllowedPlanIdsForCustomer(customer, originalPkg);

  if (packageId && Number(packageId) !== pkg.id) {
    const selected = await prisma.packagePrice.findFirst({
      where: {
        id: Number(packageId),
        planId: { in: allowedPlanIds },
        isDeleted: false,
        isActive: true,
        isOnline: true
      },
      select: pkgSelect
    });
    if (!selected) throw Object.assign(new Error('Selected package is invalid or not online-enabled'), { statusCode: 400 });
    pkg = selected;
  } else if (customer.isRechargeable && upgradePlanIds.length > 0) {
    const upgraded = await prisma.packagePrice.findMany({
      where: { planId: { in: upgradePlanIds }, isDeleted: false, isActive: true, isOnline: true },
      select: pkgSelect
    });
    if (upgraded.length > 0) {
      const durNorm = String(originalPkg.packageDuration || '').trim().toLowerCase();
      pkg = upgraded.find(c => String(c.packageDuration || '').trim().toLowerCase() === durNorm) || upgraded[0];
    }
  }

  const planPackages = await fetchPlanPackagesForCustomer(prisma, customer, originalPkg);
  const packagesList = planPackages.map((p) => ({
    id: p.id,
    name: p.packageName,
    plan_name: p.planName,
    duration: p.packageDuration,
    display: `${p.packageName} [ ${p.packageDuration} @ Rs. ${p.amount} ]`,
    amount: p.amount,
    initial_amount: p.initialAmount,
    renewal_amount: p.renewalAmount,
    is_current: p.isCurrent
  }));

  const isRechargeable = Boolean(customer.isRechargeable);
  const newPkgAmt = pkg.initialTotalWithTax ?? pkg.price ?? 0;
  const renewAmt = pkg.renewAmountWithTax ?? pkg.price ?? 0;
  let packagePrice = customer.isFree ? 0 : Number(isRechargeable ? renewAmt : newPkgAmt);

  let otcItems = (pkg.oneTimeCharges || [])
    .filter(o => !isRechargeable || o.isRenewal)
    .map(o => ({ id: o.id, name: o.name || 'addon', referenceId: o.referenceId || null, amount: Number(o.amount || 0) }));
  if (customer.isFree) otcItems = otcItems.map(it => ({ ...it, amount: 0 }));

  const dwApplied = applyDynamicDropWireCharges({ pkg, customer, isRechargeable, otcItems, baseAmount: packagePrice });
  packagePrice = dwApplied.packagePrice;
  otcItems = dwApplied.otcItems;

  const otcTotal = otcItems.reduce((s, it) => s + it.amount, 0);
  const baseAggregatedItems = [
    { type: 'package', name: pkg.packageName || 'Base Package', amount: Math.max(0, packagePrice - otcTotal) },
    ...otcItems.map(it => ({ type: 'oneTime', name: it.name, amount: it.amount, referenceId: it.referenceId || null }))
  ];

  const dueCtx = await resolveGatewayDueContext({
    prisma,
    customer,
    subscription: customer.customerSubscriptions?.[0],
    packagePrice,
    aggregatedItems: baseAggregatedItems,
    requestedPackageId: packageId
  });

  return {
    customer,
    pkg,
    packages: packagesList,
    totalAmount: dueCtx.totalAmount,
    aggregatedItems: dueCtx.aggregatedItems,
    unpaidOrderIds: dueCtx.unpaidOrderIds,
    unpaidInvoices: dueCtx.unpaidInvoices || [],
    unpaidPackages: dueCtx.unpaidPackages || [],
    payOnlyInvoices: dueCtx.payOnlyInvoices,
    isRechargeable
  };
}

async function khaltiInquiry(req, res, next) {
  try {
    const lookupIdentifier =
      req.params?.request_id ||
      req.query?.request_id ||
      req.query?.username ||
      req.body?.request_id ||
      req.body?.username ||
      null;
    const customerId = req.body?.customerId || req.query?.customerId || null;
    const packageId = req.body?.packageId || req.body?.package_id || req.query?.packageId || null;

    const { customer, pkg, packages, totalAmount, isRechargeable, payOnlyInvoices, unpaidInvoices, unpaidPackages } =
      await resolveCustomerPackageForKhalti(
        req.prisma,
        req,
        customerId,
        packageId,
        lookupIdentifier
      );

    const customerName = [customer.lead?.firstName, customer.lead?.middleName, customer.lead?.lastName]
      .filter(Boolean)
      .join(' ') || customer.customerUniqueId || `Customer #${customer.id}`;

    return res.json({
      success: true,
      payment_type: payOnlyInvoices ? 'UNPAID_INVOICE' : 'PACKAGE_RENEWAL',
      amount: totalAmount,
      customer: {
        id: customer.id,
        customer_unique_id: customer.customerUniqueId,
        customer_name: customerName,
        username: customer.connectionUsers?.[0]?.username || customer.portalUser?.email || null,
        phone: customer.lead?.phoneNumber || null,
        email: customer.lead?.email || customer.portalUser?.email || null,
        expiry_date: customer.customerSubscriptions?.[0]?.planEnd
          ? new Date(customer.customerSubscriptions[0].planEnd).toISOString().slice(0, 10)
          : null,
        is_rechargeable: isRechargeable
      },
      ...(payOnlyInvoices
        ? {
            unpaid_invoices: unpaidInvoices,
            packages: unpaidPackages
          }
        : {
            current_package: {
              id: pkg.id,
              name: pkg.packageName,
              plan_name: pkg.packagePlanDetails?.planName || null,
              duration: pkg.packageDuration,
              amount: totalAmount
            },
            packages
          })
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      error: err.message || 'Failed to fetch Khalti packages'
    });
  }
}

async function initiateKhaltiPayment(req, res, next) {
  try {
    const { customerId, packageId, returnUrl, websiteUrl } = req.body || {};
    const { secretKey, baseUrl, websiteUrl: defaultWebsite } = await getKhaltiConfig(req.prisma, req.ispId);
    if (!secretKey) {
      return res.status(400).json({ error: 'Khalti Secret Key is not configured for this ISP' });
    }

    const { customer, pkg, packages, totalAmount, unpaidOrderIds, payOnlyInvoices } = await resolveCustomerPackageForKhalti(req.prisma, req, customerId, packageId);
    if (totalAmount < 10) {
      return res.status(400).json({ error: 'Minimum Khalti payment amount is NPR 10' });
    }

    const purchaseOrderId = `KHL-${customer.id}-${pkg.id}-${Date.now()}`;
    const customerName = [customer.lead?.firstName, customer.lead?.lastName].filter(Boolean).join(' ') || customer.customerUniqueId || `Customer-${customer.id}`;
    const resolvedWebsite = websiteUrl || defaultWebsite;
    const resolvedReturnUrl = returnUrl || `${resolvedWebsite.replace(/\/+$/, '')}/payment/khalti/callback`;

    const payload = {
      return_url: resolvedReturnUrl,
      website_url: resolvedWebsite,
      amount: Math.round(totalAmount * 100),
      purchase_order_id: purchaseOrderId,
      purchase_order_name: pkg.packageName || 'Internet Renewal',
      customer_info: {
        name: customerName,
        email: customer.lead?.email || customer.portalUser?.email || 'customer@isp.local',
        phone: customer.lead?.phoneNumber || '9800000000'
      },
      merchant_customer_id: String(customer.id),
      merchant_package_id: String(pkg.id)
    };

    const response = await axios.post(`${baseUrl}/epayment/initiate/`, payload, {
      headers: {
        Authorization: `Key ${secretKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    return res.json({
      success: true,
      pidx: response.data?.pidx,
      payment_url: response.data?.payment_url,
      expires_at: response.data?.expires_at,
      expires_in: response.data?.expires_in,
      amount: totalAmount,
      purchase_order_id: purchaseOrderId,
      package_id: pkg.id,
      packages
    });
  } catch (err) {
    console.error('[KHALTI INITIATE ERROR]:', err.response?.data || err.message);
    return res.status(err.statusCode || err.response?.status || 500).json({
      error: err.response?.data?.detail || err.message || 'Failed to initiate Khalti payment'
    });
  }
}

async function completeKhaltiPayment(req, res, next) {
  try {
    const { pidx, customerId, packageId } = req.body || req.query || {};
    if (!pidx) return res.status(400).json({ error: 'pidx is required' });

    const { secretKey, baseUrl } = await getKhaltiConfig(req.prisma, req.ispId);
    if (!secretKey) {
      return res.status(400).json({ error: 'Khalti Secret Key is not configured for this ISP' });
    }

    const lookupRes = await axios.post(
      `${baseUrl}/epayment/lookup/`,
      { pidx },
      {
        headers: {
          Authorization: `Key ${secretKey}`,
          'Content-Type': 'application/json'
        },
        timeout: 15000
      }
    );

    const lookup = lookupRes.data || {};
    if (lookup.status !== 'Completed') {
      return res.status(400).json({
        success: false,
        status: lookup.status,
        error: `Khalti payment is not completed (status: ${lookup.status || 'Unknown'})`
      });
    }

    const { customer, pkg, packages, totalAmount, unpaidOrderIds, payOnlyInvoices } = await resolveCustomerPackageForKhalti(req.prisma, req, customerId, packageId);
    const paidNpr = Number(lookup.total_amount || 0) / 100;
    if (Math.abs(paidNpr - totalAmount) > 1) {
      return res.status(400).json({ error: `Payment amount mismatch. Expected NPR ${totalAmount}, got NPR ${paidNpr}` });
    }

    const existingOrder = await req.prisma.customerOrderManagement.findFirst({
      where: { paymentId: `KHALTI-${pidx}`, customerId: customer.id }
    });
    if (existingOrder) {
      return res.json({ success: true, alreadyProcessed: true, orderId: existingOrder.id, transactionId: lookup.transaction_id });
    }

    const subscription = customer.customerSubscriptions?.[0];
    if (!subscription) {
      return res.status(404).json({ error: 'Active subscription not found' });
    }

    const planStart = getDeductibleRenewalBase(subscription, new Date());
    const planEnd = computeExpiryFromBase(planStart, String(pkg.packageDuration || '1 month'));
    planEnd.setHours(0, 0, 0, 0);

    const khaltiMethod = await req.prisma.billingPaymentMethod.findFirst({
      where: { ispId: Number(req.ispId), code: 'KHALTI', isEnabled: true }
    });

    const createdOrder = await req.prisma.$transaction(async (tx) => {
      const updatedSubData = {
        planEnd,
        isTrial: false,
        isInvoicing: true,
        extensionCount: 0,
        graceDaysBalance: 0,
        compensationDays: 0,
        adminExtensionDays: 0
      };
      if (subscription.isTrial) updatedSubData.planStart = planStart;
      if (pkg.id !== subscription.package) updatedSubData.package = pkg.id;

      const updatedSub = payOnlyInvoices
        ? subscription
        : await tx.customerSubscription.update({
            where: { id: subscription.id },
            data: updatedSubData
          });
      await markUnpaidCreditOrdersPaid(tx, unpaidOrderIds, `KHALTI-${pidx}`, khaltiMethod?.id || null);

      await tx.customer.update({
        where: { id: customer.id },
        data: {
          isRechargeable: true,
          status: 'active',
          onboardStatus: 'fully_onboarded',
          ...(pkg.id !== customer.subscribedPkgId ? { subscribedPkgId: pkg.id, assignedPkg: pkg.id } : {})
        }
      });

      await tx.customerServiceConnection.updateMany({ where: { customerId: customer.id }, data: { status: 'active' } });
      await tx.connectionUser.updateMany({ where: { customerId: customer.id, isDeleted: false }, data: { isActive: true } });

      if (payOnlyInvoices && Array.isArray(unpaidOrderIds) && unpaidOrderIds.length > 0) {
        const settledOrder = await tx.customerOrderManagement.findFirst({
          where: { id: Number(unpaidOrderIds[0]) }
        });
        if (settledOrder) return settledOrder;
      }

      const allocated = await allocateNextBranchInvoiceNumber(tx, {
        ispId: req.ispId,
        customerId: customer.id,
        branchId: customer.branchId,
        subBranchId: customer.subBranchId
      });
      return tx.customerOrderManagement.create({
        data: {
          customerId: customer.id,
          subscriptionId: updatedSub.id,
          package: pkg.id,
          orderDate: new Date(),
          packageStart: planStart,
          packageEnd: planEnd,
          totalAmount: paidNpr,
          isPaid: true,
          isActive: true,
          ...(allocated.invoiceId ? { invoiceId: allocated.invoiceId } : {}),
          ...(allocated.fiscalYearId ? { fiscalYearId: allocated.fiscalYearId } : {}),
          paymentId: `KHALTI-${pidx}`,
          paymentMethodId: khaltiMethod?.id || null,
          updatedAt: new Date(),
          items: {
            create: [{
              itemName: pkg.packageName || 'Internet Renewal',
              referenceId: pkg.referenceId || null,
              itemPrice: paidNpr
            }]
          }
        }
      });
    });

    try {
      await syncOrderToAccounting(req.prisma, req.ispId, createdOrder.id);
    } catch (accErr) {
      console.warn('[KHALTI ACCOUNTING SYNC WARNING]:', accErr.message);
    }

    try {
      const radiusClient = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, req.ispId);
      const pppUsers = await req.prisma.connectionUser.findMany({
        where: { customerId: customer.id, isDeleted: false, isActive: true },
        select: { username: true }
      });
      if (radiusClient && pppUsers.length > 0) {
        const expDateStr = new Date(planEnd).toISOString().split('T')[0];
        for (const u of pppUsers) {
          await radiusClient.setExpiration(u.username, expDateStr).catch(() => {});
        }
      }
    } catch {}

    return res.json({
      success: true,
      orderId: createdOrder.id,
      transactionId: lookup.transaction_id,
      pidx,
      amount: paidNpr,
      planEnd
    });
  } catch (err) {
    console.error('[KHALTI COMPLETE ERROR]:', err.response?.data || err.message);
    return res.status(err.statusCode || err.response?.status || 500).json({
      error: err.response?.data?.detail || err.message || 'Failed to verify Khalti payment'
    });
  }
}

async function listKhaltiTransactions(req, res, next) {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const status = String(req.query.status || 'ALL').toUpperCase();
    const search = String(req.query.search || '').trim();

    const where = {
      customer: { ispId: Number(req.ispId) },
      paymentId: { startsWith: 'KHALTI' },
      isDeleted: false,
      ...(status === 'COMPLETED' ? { isPaid: true } : status === 'PENDING' ? { isPaid: false } : {}),
      ...(search ? {
        OR: [
          { paymentId: { contains: search } },
          { invoiceId: { contains: search } },
          { customer: { customerUniqueId: { contains: search } } },
          { customer: { lead: { firstName: { contains: search } } } },
          { customer: { lead: { phoneNumber: { contains: search } } } }
        ]
      } : {})
    };

    const [total, orders, khaltiService] = await Promise.all([
      req.prisma.customerOrderManagement.count({ where }),
      req.prisma.customerOrderManagement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          customer: {
            select: {
              id: true,
              customerUniqueId: true,
              lead: { select: { firstName: true, lastName: true, phoneNumber: true } }
            }
          },
          packagePrice: { select: { packageName: true } }
        }
      }),
      req.prisma.iSPService.findFirst({
        where: { ispId: Number(req.ispId), isDeleted: false, service: { code: 'KHALTI' } },
        select: { isEnabled: true, isActive: true }
      })
    ]);

    const transactions = orders.map(o => ({
      id: o.id,
      createdAt: o.createdAt,
      paidAt: o.orderDate,
      customerName: [o.customer?.lead?.firstName, o.customer?.lead?.lastName].filter(Boolean).join(' ') || `Customer #${o.customerId}`,
      customerUniqueId: o.customer?.customerUniqueId || `CUST-${o.customerId}`,
      customerPhone: o.customer?.lead?.phoneNumber || null,
      packageName: o.packagePrice?.packageName || null,
      pidx: String(o.paymentId || '').replace(/^KHALTI-/, ''),
      referenceCode: o.invoiceId || `ORD-${o.id}`,
      amount: Number(o.totalAmount || 0),
      status: o.isPaid ? 'COMPLETED' : 'PENDING'
    }));

    return res.json({
      success: true,
      serviceEnabled: Boolean(khaltiService?.isEnabled && khaltiService?.isActive),
      transactions,
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) }
    });
  } catch (err) {
    return next(err);
  }
}

async function checkKhaltiStatus(req, res, next) {
  try {
    const pidx = String(req.body?.pidx || req.params?.pidx || req.query?.pidx || '').trim();
    if (!pidx) {
      return res.status(400).json({ error: 'pidx is required' });
    }

    const { secretKey, baseUrl } = await getKhaltiConfig(req.prisma, req.ispId);
    if (!secretKey) {
      return res.status(400).json({ error: 'Khalti Secret Key is not configured for this ISP' });
    }

    const lookupRes = await axios.post(
      `${baseUrl}/epayment/lookup/`,
      { pidx },
      {
        headers: {
          Authorization: `Key ${secretKey}`,
          'Content-Type': 'application/json'
        },
        timeout: 15000,
        validateStatus: (status) => status >= 200 && status < 500
      }
    );

    const lookup = lookupRes.data || {};
    const existingOrder = await req.prisma.customerOrderManagement.findFirst({
      where: {
        paymentId: `KHALTI-${pidx}`,
        customer: { ispId: Number(req.ispId) },
        isDeleted: false
      },
      select: { id: true, isPaid: true, invoiceId: true, packageEnd: true, totalAmount: true }
    });

    if (lookupRes.status >= 400 && !lookup.status) {
      return res.status(lookupRes.status).json({
        success: false,
        pidx,
        error: lookup.detail || 'Failed to lookup Khalti transaction status',
        details: lookup
      });
    }

    return res.json({
      success: true,
      pidx,
      status: lookup.status || 'Unknown',
      transaction_id: lookup.transaction_id || null,
      total_amount_paisa: lookup.total_amount ?? null,
      amount_npr: lookup.total_amount != null ? Number(lookup.total_amount) / 100 : null,
      fee_paisa: lookup.fee ?? null,
      refunded: Boolean(lookup.refunded),
      is_completed: lookup.status === 'Completed',
      order: existingOrder || null
    });
  } catch (err) {
    console.error('[KHALTI STATUS ERROR]:', err.response?.data || err.message);
    return res.status(err.statusCode || err.response?.status || 500).json({
      error: err.response?.data?.detail || err.message || 'Failed to check Khalti payment status'
    });
  }
}

async function getKhaltiApiConfig(req, res, next) {
  try {
    const { getRequestBaseUrl } = require('../utils/requestBaseUrl');
    const hostUrl = getRequestBaseUrl(req).replace(/\/+$/, '');
    const { secretKey, baseUrl, websiteUrl, isSandbox } = await getKhaltiConfig(req.prisma, req.ispId);
    const maskedKey = secretKey
      ? (secretKey.length > 10 ? `${secretKey.slice(0, 6)}...${secretKey.slice(-4)}` : '******')
      : null;

    return res.json({
      success: true,
      environment: isSandbox ? 'sandbox' : 'production',
      isSandbox,
      khaltiBaseUrl: baseUrl,
      portalBaseUrl: `${hostUrl}/api/khalti`,
      websiteUrl,
      returnUrl: `${String(websiteUrl || hostUrl).replace(/\/+$/, '')}/payment/khalti/callback`,
      secretKeyConfigured: Boolean(secretKey),
      secretKeyMasked: maskedKey,
      docsUrl: 'https://docs.khalti.com/khalti-epayment/',
      endpoints: {
        initiate: `${hostUrl}/api/khalti/epay/initiate`,
        complete: `${hostUrl}/api/khalti/epay/complete`,
        statusPost: `${hostUrl}/api/khalti/status`,
        statusGet: `${hostUrl}/api/khalti/status/:pidx`,
        pdfDoc: `${hostUrl}/api/khalti/documentation/pdf`
      }
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  khaltiInquiry,
  initiateKhaltiPayment,
  completeKhaltiPayment,
  listKhaltiTransactions,
  checkKhaltiStatus,
  getKhaltiApiConfig,
  getKhaltiConfig
};
