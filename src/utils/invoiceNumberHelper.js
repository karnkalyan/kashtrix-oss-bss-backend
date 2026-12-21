/**
 * Shared Branch Invoice Number Allocator
 * Ensures every invoice/order creation path (renew, custom, eSewa, Khalti, Fonepay, NepalPay, initial)
 * consistently allocates the next standard invoice ID from the customer's BranchInvoiceRange.
 */

async function resolveActiveFiscalYearId(tx, ispId, explicitFiscalYearId = null) {
    const now = new Date();
    const fy = await tx.fiscalYear.findFirst({
        where: {
            ispId: Number(ispId),
            isEnabled: true,
            startDate: { lte: now },
            endDate: { gte: now },
            ...(explicitFiscalYearId ? { id: Number(explicitFiscalYearId) } : {})
        },
        orderBy: { startDate: 'desc' }
    });
    return fy?.id || explicitFiscalYearId || null;
}

async function allocateNextBranchInvoiceNumber(tx, {
    ispId,
    customerId = null,
    branchId = null,
    subBranchId = null,
    fiscalYearId = null
} = {}) {
    if (!ispId) return { invoiceId: null, fiscalYearId: null, rangeId: null };

    let resolvedBranchId = branchId ? Number(branchId) : null;
    let resolvedSubBranchId = subBranchId ? Number(subBranchId) : null;

    if (customerId && (!resolvedBranchId && !resolvedSubBranchId)) {
        const cust = await tx.customer.findUnique({
            where: { id: Number(customerId) },
            select: {
                branchId: true,
                subBranchId: true,
                lead: { select: { branchId: true, subBranchId: true } }
            }
        });
        resolvedSubBranchId = cust?.subBranchId || cust?.lead?.subBranchId || null;
        resolvedBranchId = cust?.branchId || cust?.lead?.branchId || null;
    }

    const activeFyId = await resolveActiveFiscalYearId(tx, ispId, fiscalYearId);
    if (!activeFyId) {
        return { invoiceId: null, fiscalYearId: null, rangeId: null };
    }

    const orderedBranchIds = [];
    const seen = new Set();
    let cursorId = resolvedSubBranchId || resolvedBranchId || null;
    if (resolvedSubBranchId && resolvedBranchId && resolvedSubBranchId !== resolvedBranchId) {
        orderedBranchIds.push(Number(resolvedSubBranchId));
        seen.add(Number(resolvedSubBranchId));
        cursorId = Number(resolvedBranchId);
    }
    while (cursorId && !seen.has(Number(cursorId))) {
        const idNum = Number(cursorId);
        orderedBranchIds.push(idNum);
        seen.add(idNum);
        const branchNode = await tx.branch.findUnique({
            where: { id: idNum },
            select: { id: true, parentId: true }
        });
        cursorId = branchNode?.parentId || null;
    }

    if (orderedBranchIds.length === 0) {
        return { invoiceId: null, fiscalYearId: activeFyId, rangeId: null };
    }

    const ranges = await tx.branchInvoiceRange.findMany({
        where: {
            branchId: { in: orderedBranchIds },
            fiscalYearId: activeFyId,
            isActive: true
        },
        orderBy: { id: 'desc' }
    });

    if (!ranges || ranges.length === 0) {
        return { invoiceId: null, fiscalYearId: activeFyId, rangeId: null };
    }

    // Prefer exact branch/subBranch range first along hierarchy
    let selectedRange = null;
    for (const bId of orderedBranchIds) {
        const match = ranges.find(r => Number(r.branchId) === bId && Number(r.current) <= Number(r.end));
        if (match) {
            selectedRange = match;
            break;
        }
    }

    if (!selectedRange) {
        return { invoiceId: null, fiscalYearId: activeFyId, rangeId: null };
    }

    let candidate = Number(selectedRange.current);
    const maxEnd = Number(selectedRange.end);
    while (candidate <= maxEnd) {
        const existing = await tx.customerOrderManagement.findFirst({
            where: {
                invoiceId: String(candidate),
                fiscalYearId: activeFyId,
                isDeleted: false,
                customer: { ispId: Number(ispId) }
            },
            select: { id: true }
        });
        if (!existing) {
            await tx.branchInvoiceRange.update({
                where: { id: selectedRange.id },
                data: {
                    current: candidate + 1,
                    updatedAt: new Date()
                }
            });
            return {
                invoiceId: String(candidate),
                fiscalYearId: activeFyId,
                rangeId: selectedRange.id
            };
        }
        candidate++;
    }

    return { invoiceId: null, fiscalYearId: activeFyId, rangeId: null };
}

module.exports = {
    resolveActiveFiscalYearId,
    allocateNextBranchInvoiceNumber
};
