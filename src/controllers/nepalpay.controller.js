const NepalPayQrClient = require('../services/nepalpay.service');
const { syncCustomerRadius: radiusSync } = require('../utils/customerRadiusHelper');
const { computeExpiryFromBase } = require('../utils/dateHelper');
const { allocateNextBranchInvoiceNumber } = require('../utils/invoiceNumberHelper');
const { roundMoney } = require('../utils/walletHelper');

function calculateExpiryWithGraceDeduction(baseStart, duration, graceDaysBalance, now = new Date()) {
  let endDate = computeExpiryFromBase(baseStart, duration || '1 Month');
  const graceDays = Number(graceDaysBalance || 0);
  if (graceDays > 0) {
    const deductedMs = graceDays * 24 * 60 * 60 * 1000;
    const candidate = new Date(endDate.getTime() - deductedMs);
    if (candidate > now) {
      endDate = candidate;
    }
  }
  return { newEndDate: endDate, deductedGraceDays: graceDays };
}

let nepalPaySchemaEnsured = false;

async function ensureNepalPaySchema(prisma) {
  if (nepalPaySchemaEnsured) return;
  const statements = [
    'ALTER TABLE `nepalpay_qr_transactions` MODIFY COLUMN `customerId` INT NULL',
    "ALTER TABLE `nepalpay_qr_transactions` ADD COLUMN `purpose` VARCHAR(32) NOT NULL DEFAULT 'CUSTOMER_PAYMENT'",
    'ALTER TABLE `nepalpay_qr_transactions` ADD COLUMN `targetBranchId` INT NULL',
    'ALTER TABLE `nepalpay_qr_transactions` ADD COLUMN `walletCredited` TINYINT(1) NOT NULL DEFAULT 0',
    'ALTER TABLE `branches` ADD COLUMN `showNepalPayQr` TINYINT(1) NOT NULL DEFAULT 0'
  ];
  for (const sql of statements) {
    try {
      await prisma.$executeRawUnsafe(sql);
    } catch {
      // Column already exists or already nullable
    }
  }
  nepalPaySchemaEnsured = true;
}

function isGlobalAdminRole(user) {
  const roleName = String(typeof user?.role === 'string' ? user.role : user?.role?.name || '').toLowerCase();
  return (
    roleName === 'administrator' ||
    roleName === 'admin' ||
    roleName === 'isp_admin' ||
    roleName === 'super admin' ||
    roleName.startsWith('global')
  );
}

async function resolveFiscalYearId(prisma, ispId) {
  const now = new Date();
  const active = await prisma.fiscalYear.findFirst({
    where: {
      ispId: Number(ispId),
      isEnabled: true,
      startDate: { lte: now },
      endDate: { gte: now }
    },
    orderBy: { startDate: 'desc' }
  }).catch(() => null);
  if (active) return active.id;
  const latest = await prisma.fiscalYear.findFirst({
    where: { ispId: Number(ispId), isEnabled: true },
    orderBy: { id: 'desc' }
  }).catch(() => null);
  return latest?.id || null;
}

async function resolveNepalPayMethodId(prisma, ispId) {
  const numIspId = Number(ispId);
  const existing = await prisma.billingPaymentMethod.findFirst({
    where: {
      ispId: numIspId,
      OR: [
        { code: { in: ['NEPALPAY_QR', 'NEPALPAY'] } },
        { name: { contains: 'NepalPay' } }
      ]
    },
    orderBy: { id: 'asc' }
  }).catch(() => null);
  if (existing) return existing.id;

  const created = await prisma.billingPaymentMethod.upsert({
    where: { ispId_code: { ispId: numIspId, code: 'NEPALPAY_QR' } },
    update: { isEnabled: true },
    create: {
      ispId: numIspId,
      code: 'NEPALPAY_QR',
      name: 'NepalPay',
      description: 'NEPALPAY Dynamic QR Payment',
      isEnabled: true,
      isDefault: false
    }
  }).catch(() => null);
  return created?.id || null;
}

async function finalizeWalletTopup(prisma, txnRow, { paymentRef, payerMobile, rawPayload }) {
  const amount = roundMoney(txnRow.amount || 0);
  if (amount <= 0) {
    throw new Error('Invalid wallet top-up amount.');
  }

  return prisma.$transaction(async (tx) => {
    const freshTxn = await tx.nepalPayQrTransaction.findUnique({
      where: { id: Number(txnRow.id) }
    });
    if (!freshTxn || freshTxn.status === 'SUCCESS' || freshTxn.walletCredited) {
      return { alreadyCompleted: true, orderId: null, walletCredited: true };
    }

    const now = new Date();
    const ispId = Number(freshTxn.ispId);
    const targetBranchId = freshTxn.targetBranchId ? Number(freshTxn.targetBranchId) : null;

    if (targetBranchId) {
      const branch = await tx.branch.findUnique({
        where: { id: targetBranchId },
        select: { id: true, name: true, walletBalance: true, ispId: true }
      });
      if (!branch) {
        throw new Error(`Target branch #${targetBranchId} not found for wallet credit.`);
      }
      const before = roundMoney(branch.walletBalance || 0);
      const after = roundMoney(before + amount);

      await tx.branch.update({
        where: { id: branch.id },
        data: { walletBalance: after }
      });

      await tx.$executeRawUnsafe(
        `INSERT INTO wallet_transactions
          (ispId, orderId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
         VALUES (?, NULL, 'TOPUP', 'EXTERNAL_GATEWAY', NULL, 'BRANCH', ?, ?, 'NEPALPAY_QR', ?, ?, NULL, NULL, ?, ?, NULL, ?, ?)`,
        ispId,
        branch.id,
        amount,
        paymentRef || freshTxn.traceId,
        `NEPALPAY QR Wallet Top-Up (${branch.name})`,
        before,
        after,
        payerMobile || 'NEPALPAY QR',
        now
      );
    } else {
      const isp = await tx.iSP.findUnique({
        where: { id: ispId },
        select: { id: true, companyName: true, walletBalance: true }
      });
      if (!isp) {
        throw new Error(`ISP #${ispId} not found for main wallet credit.`);
      }
      const before = roundMoney(isp.walletBalance || 0);
      const after = roundMoney(before + amount);

      await tx.iSP.update({
        where: { id: ispId },
        data: { walletBalance: after }
      });

      await tx.$executeRawUnsafe(
        `INSERT INTO wallet_transactions
          (ispId, orderId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
         VALUES (?, NULL, 'TOPUP', 'EXTERNAL_GATEWAY', NULL, 'ISP', NULL, ?, 'NEPALPAY_QR', ?, ?, NULL, NULL, ?, ?, NULL, ?, ?)`,
        ispId,
        amount,
        paymentRef || freshTxn.traceId,
        `NEPALPAY QR Main Wallet Top-Up (${isp.companyName || 'ISP'})`,
        before,
        after,
        payerMobile || 'NEPALPAY QR',
        now
      );
    }

    await tx.nepalPayQrTransaction.update({
      where: { id: Number(freshTxn.id) },
      data: {
        status: 'SUCCESS',
        walletCredited: true,
        paymentRef: paymentRef || freshTxn.traceId,
        payerMobile: payerMobile || null,
        rawPayload: rawPayload ? JSON.stringify(rawPayload) : null,
        paidAt: now
      }
    });

    return { alreadyCompleted: false, orderId: null, walletCredited: true, targetBranchId };
  });
}

async function finalizeNepalPayTransaction(prisma, txnRow, { paymentRef, payerMobile, rawPayload }) {
  if (txnRow.status === 'SUCCESS') {
    return {
      alreadyCompleted: true,
      orderId: txnRow.completedOrderId || null,
      walletCredited: Boolean(txnRow.walletCredited)
    };
  }

  if (txnRow.purpose === 'WALLET_TOPUP') {
    return finalizeWalletTopup(prisma, txnRow, { paymentRef, payerMobile, rawPayload });
  }

  const ispId = Number(txnRow.ispId);
  const customerId = Number(txnRow.customerId);
  const amount = Number(txnRow.amount || 0);

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    include: {
      customerSubscriptions: {
        where: { isActive: true },
        orderBy: { createdAt: 'desc' },
        take: 1
      }
    }
  });

  if (!customer) {
    throw new Error('Customer not found for NEPALPAY QR completion.');
  }

  let completedOrderId = txnRow.orderId ? Number(txnRow.orderId) : null;
  const paymentMethodId = await resolveNepalPayMethodId(prisma, ispId);

  if (completedOrderId) {
    const order = await prisma.customerOrderManagement.findUnique({ where: { id: completedOrderId } });
    if (order && !order.isPaid) {
      await prisma.customerOrderManagement.update({
        where: { id: completedOrderId },
        data: {
          isPaid: true,
          paymentId: paymentRef || txnRow.traceId,
          paymentMethodId: paymentMethodId || order.paymentMethodId,
          updatedAt: new Date()
        }
      });
    }
  } else {
    const pkgId = txnRow.packagePriceId ? Number(txnRow.packagePriceId) : (customer.subscribedPkgId || customer.assignedPkg);
    const pkgPrice = pkgId
      ? await prisma.packagePrice.findUnique({
          where: { id: pkgId },
          include: { packagePlanDetails: { select: { planName: true } } }
        })
      : null;

    if (pkgPrice) {
      const currentSub = customer.customerSubscriptions?.[0] || null;
      const now = new Date();
      const baseStart = currentSub?.planEnd && new Date(currentSub.planEnd) > now
        ? new Date(currentSub.planEnd)
        : now;
      const { newEndDate, deductedGraceDays } = calculateExpiryWithGraceDeduction(
        baseStart,
        pkgPrice.packageDuration || '1 month',
        currentSub?.graceDaysBalance || 0,
        now
      );

      let activeSubId;
      if (currentSub) {
        await prisma.customerSubscription.update({
          where: { id: currentSub.id },
          data: {
            package: pkgPrice.id,
            planStart: baseStart,
            planEnd: newEndDate,
            isActive: true,
            isTrial: false,
            graceDaysBalance: Math.max(0, Number(currentSub.graceDaysBalance || 0) - Number(deductedGraceDays || 0))
          }
        });
        activeSubId = currentSub.id;
      } else {
        const createdSub = await prisma.customerSubscription.create({
          data: {
            customerId,
            package: pkgPrice.id,
            planStart: baseStart,
            planEnd: newEndDate,
            isActive: true,
            isTrial: false,
            isInvoicing: true
          }
        });
        activeSubId = createdSub.id;
      }

      const fiscalYearId = await resolveFiscalYearId(prisma, ispId);
      const allocated = await allocateNextBranchInvoiceNumber(prisma, {
        ispId,
        customerId,
        fiscalYearId
      });
      const planTitle = pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName || 'Internet Package';
      const durationLabel = pkgPrice.packageDuration || '1 Month';
      // Reverse-calculate standard Nepal ISP split (Internet 2/3 with 10% TSC + 13% VAT, Support & Maintenance 1/3 with 13% VAT)
      // Total = Base * (2/3 * 1.10 + 1/3) * 1.13 = Base * (3.2 / 3) * 1.13
      const baseTotal = roundMoney(amount / ((3.2 / 3) * 1.13));
      const internetPrice = roundMoney((baseTotal * 2) / 3);
      const supportPrice = roundMoney(baseTotal - internetPrice);
      const order = await prisma.customerOrderManagement.create({
        data: {
          customerId,
          subscriptionId: activeSubId,
          package: pkgPrice.id,
          fiscalYearId: allocated.fiscalYearId || fiscalYearId || undefined,
          ...(allocated.invoiceId ? { invoiceId: allocated.invoiceId } : {}),
          totalAmount: amount,
          isPaid: true,
          isActive: true,
          paymentId: paymentRef || txnRow.traceId,
          paymentMethodId: paymentMethodId || undefined,
          orderDate: now,
          packageStart: baseStart,
          packageEnd: newEndDate,
          items: {
            create: [
              {
                itemName: `Internet (${planTitle} - ${durationLabel})`,
                referenceId: 'INT-INT',
                itemPrice: internetPrice,
                rate: internetPrice,
                quantity: 1
              },
              {
                itemName: 'Support and Maintenance',
                referenceId: 'INT-SM',
                itemPrice: supportPrice,
                rate: supportPrice,
                quantity: 1
              }
            ]
          }
        }
      });
      completedOrderId = order.id;

      await prisma.customer.update({
        where: { id: customerId },
        data: {
          status: 'ACTIVE',
          subscribedPkgId: pkgPrice.id,
          isRechargeable: true
        }
      });

      await radiusSync(prisma, customerId, { forceEnable: true }).catch((e) => {
        console.warn('[NEPALPAY_QR] radiusSync warning:', e.message);
      });
    }
  }

  if (completedOrderId) {
    try {
      const { syncOrderToAccounting } = require('../services/accountingInvoice.service');
      syncOrderToAccounting(prisma, ispId, completedOrderId).catch((e) => {
        console.warn(`[NEPALPAY_QR] accounting sync warning for order #${completedOrderId}:`, e.message);
      });
    } catch (syncErr) {
      console.warn('[NEPALPAY_QR] accounting sync init warning:', syncErr.message);
    }
  }

  await prisma.nepalPayQrTransaction.update({
    where: { id: Number(txnRow.id) },
    data: {
      status: 'SUCCESS',
      paymentRef: paymentRef || txnRow.traceId,
      payerMobile: payerMobile || null,
      rawPayload: rawPayload ? JSON.stringify(rawPayload) : null,
      completedOrderId,
      paidAt: new Date()
    }
  });

  return { alreadyCompleted: false, orderId: completedOrderId, walletCredited: false };
}

async function getNepalPayStatus(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const status = await NepalPayQrClient.getServiceStatus(req.ispId);

    const setting = await prisma.iSPSettings.findFirst({
      where: {
        ispId: Number(req.ispId),
        key: 'showNepalPayQrInCustomerPortal'
      }
    }).catch(() => null);
    const showInCustomerPortal = setting?.value === 'true';

    const roleStr = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase();
    const isCustomer = roleStr === 'customer';
    const isGlobal = isGlobalAdminRole(req.user);

    let showInBranch = false;
    let branchInfo = null;
    if (!isCustomer && req.user?.branchId) {
      branchInfo = await prisma.branch.findUnique({
        where: { id: Number(req.user.branchId) },
        select: { id: true, name: true, isReseller: true, showNepalPayQr: true }
      }).catch(() => null);
      showInBranch = Boolean(branchInfo?.showNepalPayQr);
    }

    return res.json({
      success: true,
      data: {
        ...status,
        showInCustomerPortal,
        showInBranch,
        branchId: branchInfo?.id || req.user?.branchId || null,
        branchName: branchInfo?.name || null,
        isReseller: Boolean(branchInfo?.isReseller)
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

async function generateDynamicQr(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const {
      purpose: bodyPurpose,
      branchId: bodyBranchId,
      customerId: bodyCustomerId,
      packageId,
      orderId,
      amount: bodyAmount,
      billNumber: bodyBillNumber,
      description
    } = req.body || {};

    const roleStr = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase();
    const isCustomerRole = roleStr === 'customer';
    const isGlobal = isGlobalAdminRole(req.user);
    const purpose = String(bodyPurpose || 'CUSTOMER_PAYMENT').toUpperCase();

    const client = await NepalPayQrClient.create(ispId);

    if (purpose === 'WALLET_TOPUP') {
      if (isCustomerRole) {
        return res.status(403).json({ success: false, error: 'Customers cannot generate wallet top-up QR.' });
      }
      const resolvedAmount = roundMoney(bodyAmount || 0);
      if (!Number.isFinite(resolvedAmount) || resolvedAmount <= 0) {
        return res.status(400).json({ success: false, error: 'A valid positive top-up amount is required.' });
      }

      const targetBranchId = bodyBranchId
        ? Number(bodyBranchId)
        : (req.user?.branchId ? Number(req.user.branchId) : null);

      if (!targetBranchId) {
        return res.status(403).json({ success: false, error: 'Branch, organization, or reseller context is required for wallet top-up.' });
      }
      const branch = await prisma.branch.findFirst({
        where: { id: targetBranchId, ispId, isDeleted: false },
        select: { id: true, name: true, showNepalPayQr: true }
      });
      if (!branch) {
        return res.status(404).json({ success: false, error: 'Branch not found.' });
      }
      if (!branch.showNepalPayQr) {
        return res.status(403).json({ success: false, error: 'NEPALPAY QR Top-Up is not enabled for this organization/branch/reseller.' });
      }

      const shortTs = Date.now().toString(36).toUpperCase();
      const billNumber = String(bodyBillNumber || `WT${targetBranchId || 0}-${shortTs}`).trim().slice(0, 19);
      const qrResult = await client.generateDynamicQr({
        amount: resolvedAmount,
        billNumber,
        referenceLabel: billNumber,
        purpose: description || `Wallet Topup${targetBranchId ? ` BR-${targetBranchId}` : ''}`
      });

      const txn = await prisma.nepalPayQrTransaction.create({
        data: {
          ispId,
          customerId: null,
          orderId: null,
          packagePriceId: null,
          purpose: 'WALLET_TOPUP',
          targetBranchId,
          walletCredited: false,
          traceId: qrResult.validationTraceId,
          billNumber: qrResult.billNumber,
          amount: resolvedAmount,
          qrString: qrResult.qrString,
          status: 'PENDING',
          rawPayload: JSON.stringify(qrResult.rawResponse || {})
        }
      });

      const wsManager = req.app?.get('webSocketManager');
      client.startQrWebSocketWatcher({
        traceId: txn.traceId,
        billNumber: txn.billNumber,
        wsId: `wt_${txn.id}_${Date.now()}`,
        onParsed: (msg) => {
          if (wsManager) {
            wsManager.emitEvent('nepalpay.qr.parsed', {
              ispId,
              traceId: txn.traceId,
              billNumber: txn.billNumber,
              status: msg?.status || 'ENTR PARSED',
              message: msg?.message || 'QR scanned'
            });
          }
        },
        onCompleted: async (msg) => {
          const fresh = await prisma.nepalPayQrTransaction.findUnique({ where: { id: txn.id } }).catch(() => null);
          if (fresh && fresh.status !== 'SUCCESS') {
            await finalizeNepalPayTransaction(prisma, fresh, {
              paymentRef: msg?.txn_id || fresh.traceId,
              rawPayload: msg
            }).catch((err) => {
              console.error(`[NEPALPAY_QR] finalizeWalletTopup error (txn #${txn.id}):`, err?.message || err);
            });
          }
          if (wsManager) {
            wsManager.emitEvent('nepalpay.qr.completed', {
              ispId,
              traceId: txn.traceId,
              billNumber: txn.billNumber,
              status: 'COMPLETED'
            });
          }
        }
      });

      return res.json({
        success: true,
        data: {
          id: txn.id,
          purpose: 'WALLET_TOPUP',
          targetBranchId,
          traceId: txn.traceId,
          billNumber: txn.billNumber,
          amount: Number(txn.amount),
          qrString: txn.qrString,
          qrExpirationDate: qrResult.qrExpirationDate,
          status: txn.status
        }
      });
    }

    // Customer payment / renewal flow
    if (isCustomerRole) {
      const setting = await prisma.iSPSettings.findFirst({
        where: { ispId, key: 'showNepalPayQrInCustomerPortal' }
      }).catch(() => null);
      if (setting?.value !== 'true') {
        return res.status(403).json({ success: false, error: 'NEPALPAY QR is disabled in customer portal.' });
      }
    }

    const customerId = isCustomerRole
      ? Number(req.user?.customerId)
      : Number(bodyCustomerId || req.user?.customerId);

    if (!customerId) {
      return res.status(400).json({ success: false, error: 'Customer ID is required.' });
    }

    const customer = await prisma.customer.findFirst({
      where: { id: customerId, ispId, isDeleted: false },
      include: { lead: { select: { firstName: true, lastName: true } } }
    });
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found.' });
    }

    let resolvedAmount = Number(bodyAmount || 0);
    const resolvedPackageId = packageId ? Number(packageId) : null;
    const resolvedOrderId = orderId ? Number(orderId) : null;
    let resolvedDesc = description || '';

    if (resolvedOrderId) {
      const order = await prisma.customerOrderManagement.findFirst({
        where: { id: resolvedOrderId, customerId, isDeleted: false }
      });
      if (!order) {
        return res.status(404).json({ success: false, error: 'Invoice/Order not found.' });
      }
      if (!resolvedAmount) {
        resolvedAmount = Number(order.totalAmount || 0);
      }
      resolvedDesc = resolvedDesc || `Invoice #${order.invoiceId || order.id}`;
    } else if (resolvedPackageId) {
      const pkg = await prisma.packagePrice.findFirst({
        where: { id: resolvedPackageId, ispId, isDeleted: false },
        include: { packagePlanDetails: { select: { planName: true } } }
      });
      if (!pkg) {
        return res.status(404).json({ success: false, error: 'Selected package not found.' });
      }
      if (!resolvedAmount) {
        const renewPrice = pkg.renewAmountWithTax !== null && pkg.renewAmountWithTax !== undefined
          ? Number(pkg.renewAmountWithTax)
          : Number(pkg.amountWithTax || 0);
        resolvedAmount = renewPrice;
      }
      resolvedDesc = resolvedDesc || `${pkg.packagePlanDetails?.planName || pkg.packageName || 'Package'} (${pkg.packageDuration || ''})`;
    }

    if (!Number.isFinite(resolvedAmount) || resolvedAmount <= 0) {
      return res.status(400).json({ success: false, error: 'A valid positive transaction amount is required.' });
    }

    const shortTs = Date.now().toString(36).toUpperCase();
    const billNumber = String(bodyBillNumber || `NP${customerId}-${shortTs}`).trim().slice(0, 19);
    const qrResult = await client.generateDynamicQr({
      amount: resolvedAmount,
      billNumber,
      referenceLabel: billNumber,
      purpose: resolvedDesc || `ISP Payment ${customer.customerUniqueId || customerId}`
    });

    const txn = await prisma.nepalPayQrTransaction.create({
      data: {
        ispId,
        customerId,
        orderId: resolvedOrderId,
        packagePriceId: resolvedPackageId,
        purpose: 'CUSTOMER_PAYMENT',
        targetBranchId: null,
        walletCredited: false,
        traceId: qrResult.validationTraceId,
        billNumber: qrResult.billNumber,
        amount: resolvedAmount,
        qrString: qrResult.qrString,
        status: 'PENDING',
        rawPayload: JSON.stringify(qrResult.rawResponse || {})
      }
    });

    const wsManager = req.app?.get('webSocketManager');
    client.startQrWebSocketWatcher({
      traceId: txn.traceId,
      billNumber: txn.billNumber,
      wsId: `cp_${txn.id}_${Date.now()}`,
      onParsed: (msg) => {
        if (wsManager) {
          wsManager.emitEvent('nepalpay.qr.parsed', {
            ispId,
            traceId: txn.traceId,
            billNumber: txn.billNumber,
            status: msg?.status || 'ENTR PARSED',
            message: msg?.message || 'QR scanned'
          });
        }
      },
      onCompleted: async (msg) => {
        const fresh = await prisma.nepalPayQrTransaction.findUnique({ where: { id: txn.id } }).catch(() => null);
        if (fresh && fresh.status !== 'SUCCESS') {
          await finalizeNepalPayTransaction(prisma, fresh, {
            paymentRef: msg?.txn_id || fresh.traceId,
            rawPayload: msg
          }).catch((err) => {
            console.error(`[NEPALPAY_QR] finalizeCustomerPayment error (txn #${txn.id}):`, err?.message || err);
          });
        }
        if (wsManager) {
          wsManager.emitEvent('nepalpay.qr.completed', {
            ispId,
            traceId: txn.traceId,
            billNumber: txn.billNumber,
            status: 'COMPLETED'
          });
        }
      }
    });

    return res.json({
      success: true,
      data: {
        id: txn.id,
        purpose: 'CUSTOMER_PAYMENT',
        traceId: txn.traceId,
        billNumber: txn.billNumber,
        amount: Number(txn.amount),
        qrString: txn.qrString,
        qrExpirationDate: qrResult.qrExpirationDate,
        status: txn.status
      }
    });
  } catch (error) {
    console.error('[NEPALPAY_QR] generateDynamicQr error:', error.message);
    return res.status(400).json({ success: false, error: error.message });
  }
}

async function checkQrPaymentStatus(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const traceId = String(req.params.traceId || '').trim();
    if (!traceId) {
      return res.status(400).json({ success: false, error: 'traceId is required.' });
    }

    const txn = await prisma.nepalPayQrTransaction.findFirst({
      where: { traceId, ispId }
    });
    if (!txn) {
      return res.status(404).json({ success: false, error: 'QR transaction not found.' });
    }

    if (txn.status === 'SUCCESS') {
      return res.json({
        success: true,
        data: {
          traceId: txn.traceId,
          status: 'SUCCESS',
          purpose: txn.purpose,
          walletCredited: Boolean(txn.walletCredited),
          completedOrderId: txn.completedOrderId,
          paidAt: txn.paidAt
        }
      });
    }

    try {
      const client = await NepalPayQrClient.create(ispId);
      const remoteStatus = await client.checkTransactionStatus(txn.traceId, txn.billNumber);
      if (remoteStatus?.paid) {
        const finalized = await finalizeNepalPayTransaction(prisma, txn, {
          paymentRef: remoteStatus.paymentRef,
          rawPayload: remoteStatus.rawResponse
        });
        return res.json({
          success: true,
          data: {
            traceId: txn.traceId,
            status: 'SUCCESS',
            purpose: txn.purpose,
            walletCredited: Boolean(finalized.walletCredited),
            completedOrderId: finalized.orderId
          }
        });
      }
    } catch (pollErr) {
      console.warn('[NEPALPAY_QR] remote status poll skipped:', pollErr.message);
    }

    return res.json({
      success: true,
      data: {
        traceId: txn.traceId,
        status: txn.status,
        purpose: txn.purpose,
        walletCredited: Boolean(txn.walletCredited),
        completedOrderId: txn.completedOrderId || null
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

/**
 * Official NCHL Gateway_QR.pdf Section 1.2.1 Payment Posting Callback:
 * POST {base_url}/api/nchl/payment/callback
 * Authorization: Basic Auth
 * Signature: HMAC-SHA256 of (txnId + billNumber)
 */
async function nchlPaymentCallback(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const body = req.body || {};
    const {
      txnId,
      billNumber,
      referenceLabel,
      amount,
      debtorMobile
    } = body;

    const searchConditions = [];
    if (billNumber) searchConditions.push({ billNumber: String(billNumber).trim() });
    if (referenceLabel) searchConditions.push({ traceId: String(referenceLabel).trim() });
    if (txnId) searchConditions.push({ traceId: String(txnId).trim() });

    if (searchConditions.length === 0) {
      return res.status(400).json({
        responseCode: 'E001',
        responseStatus: 'FAILED',
        responseMessage: 'billNumber or referenceLabel is required.'
      });
    }

    const txn = await prisma.nepalPayQrTransaction.findFirst({
      where: { OR: searchConditions },
      orderBy: { id: 'desc' }
    });

    if (!txn) {
      return res.status(404).json({
        responseCode: '404',
        responseStatus: 'FAILED',
        responseMessage: 'Transaction not found.'
      });
    }

    const client = await NepalPayQrClient.create(txn.ispId);
    const authCheck = client.verifyCallbackAuthAndSignature(req.headers, body);
    if (!authCheck.ok) {
      return res.status(401).json({
        responseCode: '401',
        responseStatus: 'FAILED',
        responseMessage: authCheck.reason
      });
    }

    if (amount !== undefined && amount !== null) {
      const paidAmt = Number(amount);
      const expectedAmt = Number(txn.amount || 0);
      if (!Number.isFinite(paidAmt) || Math.abs(paidAmt - expectedAmt) > 0.05) {
        return res.status(400).json({
          responseCode: 'E002',
          responseStatus: 'FAILED',
          responseMessage: `Amount mismatch: expected ${expectedAmt}, got ${paidAmt}`
        });
      }
    }

    const finalized = await finalizeNepalPayTransaction(prisma, txn, {
      paymentRef: txnId ? String(txnId) : txn.traceId,
      payerMobile: debtorMobile ? String(debtorMobile) : null,
      rawPayload: body
    });

    return res.json({
      responseCode: '000',
      responseStatus: 'SUCCESS',
      responseMessage: finalized.alreadyCompleted ? 'Transaction already processed.' : 'Payment posted successfully.',
      orderId: finalized.orderId || null,
      walletCredited: Boolean(finalized.walletCredited)
    });
  } catch (error) {
    console.error('[NEPALPAY_QR] nchlPaymentCallback error:', error.message);
    return res.status(500).json({
      responseCode: 'E999',
      responseStatus: 'FAILED',
      responseMessage: error.message
    });
  }
}

async function confirmPaymentWebhook(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const body = req.body || {};
    const traceId = String(body.validationTraceId || body.traceId || body.referenceLabel || '').trim();
    const billNumber = String(body.billNumber || '').trim();
    const paymentRef = String(body.transactionId || body.txnId || body.paymentRef || traceId || billNumber).trim();
    const payerMobile = body.payerMobile || body.debtorMobile || body.mobileNumber || null;

    if (!traceId && !billNumber) {
      return res.status(400).json({ status: 'FAILED', message: 'validationTraceId or billNumber is required.' });
    }

    const txn = await prisma.nepalPayQrTransaction.findFirst({
      where: traceId ? { traceId } : { billNumber },
      orderBy: { id: 'desc' }
    });
    if (!txn) {
      return res.status(404).json({ status: 'FAILED', message: 'QR transaction not found.' });
    }

    const finalized = await finalizeNepalPayTransaction(prisma, txn, {
      paymentRef,
      payerMobile,
      rawPayload: body
    });

    return res.json({
      status: 'SUCCESS',
      message: finalized.alreadyCompleted ? 'Transaction already processed.' : 'Payment confirmed and processed.',
      orderId: finalized.orderId,
      walletCredited: Boolean(finalized.walletCredited)
    });
  } catch (error) {
    console.error('[NEPALPAY_QR] confirmPaymentWebhook error:', error.message);
    return res.status(500).json({ status: 'FAILED', message: error.message });
  }
}

async function markQrPaymentPaid(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const { traceId, paymentRef } = req.body || {};
    if (!traceId) {
      return res.status(400).json({ success: false, error: 'traceId is required.' });
    }

    const txn = await prisma.nepalPayQrTransaction.findFirst({
      where: { traceId: String(traceId).trim(), ispId }
    });
    if (!txn) {
      return res.status(404).json({ success: false, error: 'Transaction not found.' });
    }
    if (txn.purpose === 'WALLET_TOPUP') {
      return res.status(403).json({
        success: false,
        error: 'Wallet top-up transactions can only be credited automatically upon NCHL payment success.'
      });
    }

    const finalized = await finalizeNepalPayTransaction(prisma, txn, {
      paymentRef: paymentRef || `MANUAL-${txn.traceId}`,
      rawPayload: { manualConfirmedBy: req.user?.id || null }
    });

    return res.json({
      success: true,
      data: {
        traceId: txn.traceId,
        status: 'SUCCESS',
        completedOrderId: finalized.orderId
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

async function listTransactions(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const txns = await prisma.nepalPayQrTransaction.findMany({
      where: { ispId },
      orderBy: { id: 'desc' },
      take: 200
    });
    const custIds = [...new Set(txns.map((t) => t.customerId).filter(Boolean))];
    const customers = custIds.length
      ? await prisma.customer.findMany({
          where: { id: { in: custIds } },
          select: { id: true, customerUniqueId: true, lead: { select: { firstName: true, lastName: true } } }
        })
      : [];
    const custMap = new Map(customers.map((c) => [c.id, c]));
    const data = txns.map((t) => {
      const c = t.customerId ? custMap.get(t.customerId) : null;
      return {
        ...t,
        amount: Number(t.amount || 0),
        customerUniqueId: c?.customerUniqueId || null,
        firstName: c?.lead?.firstName || null,
        lastName: c?.lead?.lastName || null
      };
    });
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

module.exports = {
  getNepalPayStatus,
  generateDynamicQr,
  checkQrPaymentStatus,
  nchlPaymentCallback,
  confirmPaymentWebhook,
  markQrPaymentPaid,
  listTransactions
};
