const { ensureFinanceSchemaOnce } = require('./ensureFinanceSchema');

function roundMoney(val) {
  return Math.round(Number(val || 0) * 100) / 100;
}

async function resolveOrCreateWallet(tx, { ispId, branchId = null, initialBalance = 0 }) {
  let wallet = await tx.wallet.findFirst({
    where: branchId ? { branchId: Number(branchId) } : { ispId: Number(ispId), branchId: null, resellerId: null },
  });
  if (!wallet) {
    wallet = await tx.wallet.create({
      data: {
        ispId: Number(ispId),
        branchId: branchId ? Number(branchId) : null,
        balance: initialBalance,
        updatedAt: new Date(),
      },
    });
  }
  return wallet;
}

async function recordWalletLedger(tx, {
  ispId,
  branchId = null,
  orderId = null,
  transactionType,
  type,
  amount,
  balanceAfter,
  referenceNumber = null,
  description = null,
  createdById = null,
  metadata = null,
}) {
  const wallet = await resolveOrCreateWallet(tx, { ispId, branchId, initialBalance: balanceAfter });
  return tx.walletTransaction.create({
    data: {
      walletId: wallet.id,
      ispId: Number(ispId),
      orderId: orderId ? Number(orderId) : null,
      transactionType,
      type,
      amount,
      balanceAfter,
      reference: referenceNumber,
      description,
      createdById: createdById ? Number(createdById) : null,
      metadata: metadata || undefined,
    },
  });
}

/**
 * Resolve which wallet (Sub-Branch, Parent Organization, or Company Main Account)
 * is responsible for a customer's recharge/payment, validate sufficient balance
 * with a row-level lock (`FOR UPDATE`), deduct the amount, and record a
 * `RECHARGE_DEDUCTION` ledger entry in `wallet_transactions`.
 *
 * MUST be called inside a Prisma interactive transaction (`tx`).
 */
async function validateAndDeductWalletForRecharge(tx, {
  ispId,
  customer,
  amount,
  paymentMethod = 'CASH',
  referenceNumber = null,
  notes = null,
  orderId = null,
  performedById = null,
  performedByName = 'System'
}) {
  const numericAmount = roundMoney(amount);
  if (isNaN(numericAmount) || numericAmount <= 0) {
    return { skipped: true, amount: 0 };
  }

  const numericIspId = Number(ispId);
  let resolvedSubBranchId = customer?.subBranchId || customer?.lead?.subBranchId || null;
  if (!resolvedSubBranchId && customer?.leadId) {
    const leadRecord = await tx.lead.findUnique({
      where: { id: Number(customer.leadId) },
      select: { subBranchId: true }
    });
    if (leadRecord?.subBranchId) {
      resolvedSubBranchId = Number(leadRecord.subBranchId);
    }
  }
  const effectiveBranchId = resolvedSubBranchId
    ? Number(resolvedSubBranchId)
    : (customer?.branchId ? Number(customer.branchId) : null);

  const methodCode = String(paymentMethod || 'CASH').trim().toUpperCase().slice(0, 60);
  const refStr = referenceNumber ? String(referenceNumber).trim().slice(0, 120) : null;
  const notesStr = notes ? String(notes).trim() : null;

  if (effectiveBranchId) {
    const branchRows = await tx.$queryRawUnsafe(
      'SELECT "id", "name", "code", "parentId", "walletBalance" FROM "branches" WHERE "id" = $1 AND "ispId" = $2 AND "isDeleted" = FALSE FOR UPDATE',
      effectiveBranchId,
      numericIspId
    );
    const branch = branchRows?.[0];
    if (!branch) {
      throw Object.assign(
        new Error('Customer branch/organization not found for wallet validation.'),
        { statusCode: 404 }
      );
    }

    const isSubBranch = Boolean(branch.parentId);
    let parentName = null;
    if (isSubBranch) {
      const parentRows = await tx.$queryRawUnsafe(
        'SELECT "name" FROM "branches" WHERE "id" = $1 AND "ispId" = $2 LIMIT 1',
        Number(branch.parentId),
        numericIspId
      );
      parentName = parentRows?.[0]?.name || null;
    }

    const balanceBefore = roundMoney(branch.walletBalance);
    if (balanceBefore < numericAmount) {
      const entityWord = isSubBranch ? 'branch' : 'organization';
      const hint = isSubBranch
        ? `Please transfer funds from ${parentName ? `parent organization "${parentName}"` : 'its parent organization'} first.`
        : 'Please allocate funds from the Company Main Account first.';
      throw Object.assign(
        new Error(
          `Insufficient wallet balance in ${entityWord} "${branch.name}". Available: NPR ${balanceBefore.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, Required: NPR ${numericAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. ${hint}`
        ),
        { statusCode: 400 }
      );
    }

    const balanceAfter = roundMoney(balanceBefore - numericAmount);
    await tx.$executeRawUnsafe(
      'UPDATE "branches" SET "walletBalance" = $1 WHERE "id" = $2',
      balanceAfter,
      effectiveBranchId
    );

    const fromEntityType = isSubBranch ? 'BRANCH' : 'ORGANIZATION';
    await recordWalletLedger(tx, {
      ispId: numericIspId,
      branchId: effectiveBranchId,
      orderId,
      transactionType: 'RECHARGE_DEDUCTION',
      type: 'DEBIT',
      amount: numericAmount,
      balanceAfter,
      referenceNumber: refStr,
      description: notesStr,
      createdById: performedById,
      metadata: {
        fromEntityType,
        fromBranchId: effectiveBranchId,
        toEntityType: 'CUSTOMER',
        paymentMethod: methodCode,
        balanceBefore,
        balanceAfter,
        performedByName,
      },
    });

    return {
      skipped: false,
      entityType: fromEntityType,
      branchId: effectiveBranchId,
      entityName: branch.name,
      amount: numericAmount,
      balanceBefore,
      balanceAfter
    };
  }

  // Fallback for direct Company customers (no branch/organization assigned)
  const ispRows = await tx.$queryRawUnsafe(
    'SELECT "id", "companyName", "walletBalance" FROM "ISP" WHERE "id" = $1 FOR UPDATE',
    numericIspId
  );
  const isp = ispRows?.[0];
  if (!isp) {
    throw Object.assign(new Error('Company account not found for wallet validation.'), { statusCode: 404 });
  }

  const balanceBefore = roundMoney(isp.walletBalance);
  if (balanceBefore < numericAmount) {
    throw Object.assign(
      new Error(
        `Insufficient Company Main Account wallet balance. Available: NPR ${balanceBefore.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, Required: NPR ${numericAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Please add funds to the Company Wallet first.`
      ),
      { statusCode: 400 }
    );
  }

  const balanceAfter = roundMoney(balanceBefore - numericAmount);
  await tx.$executeRawUnsafe(
    'UPDATE "ISP" SET "walletBalance" = $1 WHERE "id" = $2',
    balanceAfter,
    numericIspId
  );

  await recordWalletLedger(tx, {
    ispId: numericIspId,
    branchId: null,
    orderId,
    transactionType: 'RECHARGE_DEDUCTION',
    type: 'DEBIT',
    amount: numericAmount,
    balanceAfter,
    referenceNumber: refStr,
    description: notesStr,
    createdById: performedById,
    metadata: {
      fromEntityType: 'COMPANY',
      fromBranchId: null,
      toEntityType: 'CUSTOMER',
      paymentMethod: methodCode,
      balanceBefore,
      balanceAfter,
      performedByName,
    },
  });

  return {
    skipped: false,
    entityType: 'COMPANY',
    branchId: null,
    entityName: isp.companyName || 'Company Main Account',
    amount: numericAmount,
    balanceBefore,
    balanceAfter
  };
}

/**
 * Ensure finance schema exists before entering a `$transaction`.
 */
async function ensureWalletSchemaBeforeTx(prisma) {
  await ensureFinanceSchemaOnce(prisma);
}

async function getBranchCreditPolicy(prismaOrTx, { ispId, customer }) {
  await ensureFinanceSchemaOnce(prismaOrTx);
  const effectiveBranchId = customer?.subBranchId
    ? Number(customer.subBranchId)
    : (customer?.branchId ? Number(customer.branchId) : null);
  if (!effectiveBranchId) {
    return { allowCredit: true, deductBalanceOnCredit: true, allowTrialToActive: true, branchName: null };
  }
  const rows = await prismaOrTx.$queryRawUnsafe(
    'SELECT "id", "name", "allowCredit", "deductBalanceOnCredit", "allowTrialToActive" FROM "branches" WHERE "id" = $1 AND "ispId" = $2 AND "isDeleted" = FALSE LIMIT 1',
    effectiveBranchId,
    Number(ispId)
  ).catch(() => []);
  const row = rows?.[0];
  if (!row) {
    return { allowCredit: true, deductBalanceOnCredit: true, allowTrialToActive: true, branchName: null };
  }
  return {
    allowCredit: row.allowCredit !== 0 && row.allowCredit !== false,
    deductBalanceOnCredit: row.deductBalanceOnCredit !== 0 && row.deductBalanceOnCredit !== false,
    allowTrialToActive: row.allowTrialToActive !== 0 && row.allowTrialToActive !== false,
    branchName: row.name || null
  };
}

async function hasCreditOrderWalletDeduction(tx, { ispId, orderId }) {
  if (!orderId) return false;
  const rows = await tx.$queryRawUnsafe(
    'SELECT "id" FROM "wallet_transactions" WHERE "ispId" = $1 AND "transactionType" = $2 AND "reference" = $3 LIMIT 1',
    Number(ispId),
    'RECHARGE_DEDUCT',
    `CREDIT-ORD-${Number(orderId)}`
  ).catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

function normalizeDeductionRow(row) {
  if (!row) return null;
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  return {
    id: row.id,
    fromEntityType: meta.fromEntityType || null,
    fromBranchId: meta.fromBranchId ? Number(meta.fromBranchId) : null,
    amount: Number(row.amount || 0),
    paymentMethod: meta.paymentMethod || 'CASH',
    referenceNumber: row.reference || null,
    createdAt: row.createdAt,
  };
}

async function findWalletDeductionForOrder(prismaOrTx, { ispId, order }) {
  if (!order?.id) return null;
  const numericIspId = Number(ispId);
  const ordId = Number(order.id);

  const byOrderId = await prismaOrTx.$queryRawUnsafe(
    'SELECT "id", "amount", "reference", "metadata", "createdAt" FROM "wallet_transactions" WHERE "ispId" = $1 AND "transactionType" = $2 AND "orderId" = $3 ORDER BY "id" DESC LIMIT 1',
    numericIspId,
    'RECHARGE_DEDUCTION',
    ordId
  ).catch(() => []);
  if (Array.isArray(byOrderId) && byOrderId.length > 0) return normalizeDeductionRow(byOrderId[0]);

  const refCandidates = [
    `CREDIT-ORD-${ordId}`,
    `ORD-${ordId}`,
    order.invoiceId ? String(order.invoiceId).trim() : null
  ].filter(Boolean);
  if (refCandidates.length > 0) {
    const placeholders = refCandidates.map((_, idx) => `$${idx + 2}`).join(', ');
    const byRef = await prismaOrTx.$queryRawUnsafe(
      `SELECT "id", "amount", "reference", "metadata", "createdAt" FROM "wallet_transactions" WHERE "ispId" = $1 AND "transactionType" = 'RECHARGE_DEDUCTION' AND "reference" IN (${placeholders}) ORDER BY "id" DESC LIMIT 1`,
      numericIspId,
      ...refCandidates
    ).catch(() => []);
    if (Array.isArray(byRef) && byRef.length > 0) return normalizeDeductionRow(byRef[0]);
  }

  return null;
}

async function refundWalletForCancelledOrder(tx, {
  ispId,
  order,
  deductionAmount = 0,
  performedById = null,
  performedByName = 'System',
  reason = null
}) {
  const numericIspId = Number(ispId);
  const ordId = Number(order.id);
  const refundRef = `CANCEL-REFUND-ORD-${ordId}`;

  const existingRefund = await tx.$queryRawUnsafe(
    'SELECT "id", "amount" FROM "wallet_transactions" WHERE "ispId" = $1 AND "transactionType" = $2 AND "reference" = $3 LIMIT 1',
    numericIspId,
    'INVOICE_CANCEL_REFUND',
    refundRef
  ).catch(() => []);
  if (Array.isArray(existingRefund) && existingRefund.length > 0) {
    return { refunded: false, alreadyRefunded: true, originalDeducted: 0, deductionAmount: 0, refundableAmount: 0 };
  }

  const deductionRow = await findWalletDeductionForOrder(tx, { ispId: numericIspId, order });
  if (!deductionRow || roundMoney(deductionRow.amount) <= 0) {
    return { refunded: false, originalDeducted: 0, deductionAmount: 0, refundableAmount: 0 };
  }

  const originalDeducted = roundMoney(deductionRow.amount);
  const usedDeduction = Math.min(originalDeducted, Math.max(0, roundMoney(deductionAmount)));
  const refundableAmount = Math.max(0, roundMoney(originalDeducted - usedDeduction));

  if (refundableAmount <= 0) {
    return {
      refunded: false,
      entityType: deductionRow.fromEntityType,
      branchId: deductionRow.fromBranchId,
      originalDeducted,
      deductionAmount: usedDeduction,
      refundableAmount: 0
    };
  }

  const refundNotes = `Cancel refund for Order #${ordId}${order.invoiceId ? ` (Inv #${order.invoiceId})` : ''} | Paid/Deducted: NPR ${originalDeducted}, Used Deduction: NPR ${usedDeduction}, Refunded: NPR ${refundableAmount}${reason ? ` | Reason: ${reason}` : ''}`;

  if ((deductionRow.fromEntityType === 'BRANCH' || deductionRow.fromEntityType === 'ORGANIZATION') && deductionRow.fromBranchId) {
    const branchRows = await tx.$queryRawUnsafe(
      'SELECT "id", "name", "walletBalance" FROM "branches" WHERE "id" = $1 AND "ispId" = $2 FOR UPDATE',
      Number(deductionRow.fromBranchId),
      numericIspId
    );
    const branch = branchRows?.[0];
    if (branch) {
      const balBefore = roundMoney(branch.walletBalance);
      const balAfter = roundMoney(balBefore + refundableAmount);
      await tx.$executeRawUnsafe(
        'UPDATE "branches" SET "walletBalance" = $1 WHERE "id" = $2',
        balAfter,
        Number(deductionRow.fromBranchId)
      );
      await recordWalletLedger(tx, {
        ispId: numericIspId,
        branchId: Number(deductionRow.fromBranchId),
        orderId: ordId,
        transactionType: 'INVOICE_CANCEL_REFUND',
        type: 'CREDIT',
        amount: refundableAmount,
        balanceAfter: balAfter,
        referenceNumber: refundRef,
        description: refundNotes,
        createdById: performedById,
        metadata: {
          fromEntityType: 'CUSTOMER',
          toEntityType: deductionRow.fromEntityType,
          toBranchId: Number(deductionRow.fromBranchId),
          paymentMethod: 'REFUND',
          balanceBefore: balBefore,
          balanceAfter: balAfter,
          performedByName,
        },
      });
      return {
        refunded: true,
        entityType: deductionRow.fromEntityType,
        branchId: Number(deductionRow.fromBranchId),
        entityName: branch.name,
        originalDeducted,
        deductionAmount: usedDeduction,
        refundableAmount,
        balanceBefore: balBefore,
        balanceAfter: balAfter
      };
    }
  } else if (deductionRow.fromEntityType === 'COMPANY') {
    const ispRows = await tx.$queryRawUnsafe(
      'SELECT "id", "companyName", "walletBalance" FROM "ISP" WHERE "id" = $1 FOR UPDATE',
      numericIspId
    );
    const isp = ispRows?.[0];
    if (isp) {
      const balBefore = roundMoney(isp.walletBalance);
      const balAfter = roundMoney(balBefore + refundableAmount);
      await tx.$executeRawUnsafe(
        'UPDATE "ISP" SET "walletBalance" = $1 WHERE "id" = $2',
        balAfter,
        numericIspId
      );
      await recordWalletLedger(tx, {
        ispId: numericIspId,
        branchId: null,
        orderId: ordId,
        transactionType: 'INVOICE_CANCEL_REFUND',
        type: 'CREDIT',
        amount: refundableAmount,
        balanceAfter: balAfter,
        referenceNumber: refundRef,
        description: refundNotes,
        createdById: performedById,
        metadata: {
          fromEntityType: 'CUSTOMER',
          toEntityType: 'COMPANY',
          paymentMethod: 'REFUND',
          balanceBefore: balBefore,
          balanceAfter: balAfter,
          performedByName,
        },
      });
      return {
        refunded: true,
        entityType: 'COMPANY',
        branchId: null,
        entityName: isp.companyName || 'Company Main Account',
        originalDeducted,
        deductionAmount: usedDeduction,
        refundableAmount,
        balanceBefore: balBefore,
        balanceAfter: balAfter
      };
    }
  }

  return { refunded: false, originalDeducted, deductionAmount: usedDeduction, refundableAmount: 0 };
}

module.exports = {
  roundMoney,
  validateAndDeductWalletForRecharge,
  findWalletDeductionForOrder,
  refundWalletForCancelledOrder,
  ensureWalletSchemaBeforeTx,
  getBranchCreditPolicy,
  hasCreditOrderWalletDeduction
};
