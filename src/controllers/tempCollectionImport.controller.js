const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { syncCustomerRadius } = require('../utils/customerRadiusHelper');
const { RadiusClient } = require('../services/radiusClient');
const { atPlanBoundary } = require('../utils/dateHelper');

const DEFAULT_EXCEL_PATH = path.resolve(
  __dirname,
  '../../../migrations/arrownet/collection-new-internet-2026-11-22 - 2026-12-02-1796209136.xlsx'
);

function normalizeStr(v) {
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizePlanSlug(v) {
  return String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeDuration(v) {
  const s = normalizeStr(v);
  const m = s.match(/(\d+)\s*(day|month|year)/i);
  if (!m) return s;
  return `${Number(m[1])} ${m[2].toLowerCase()}`;
}

function toYmd(dateVal) {
  if (!dateVal) return null;
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function parseExcelDate(val) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val.getTime())) return val;
  if (typeof val === 'number') {
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed) return new Date(parsed.y, parsed.m - 1, parsed.d, parsed.H || 0, parsed.M || 0, parsed.S || 0);
  }
  const str = String(val).trim();
  if (!str) return null;
  const d = new Date(str.includes('T') ? str : str.replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d;
}

async function importTempCollectionExcel(req, res) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const dryRun = String(req.body?.dryRun ?? req.query?.dryRun ?? 'false').toLowerCase() === 'true';
  const syncSkippedRadius = String(req.body?.syncSkippedRadius ?? req.query?.syncSkippedRadius ?? 'false').toLowerCase() === 'true';

  try {
    let wb;
    if (req.file && req.file.buffer) {
      wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    } else {
      const targetPath = req.body?.filePath ? path.resolve(String(req.body.filePath)) : DEFAULT_EXCEL_PATH;
      if (!fs.existsSync(targetPath)) {
        return res.status(404).json({ success: false, error: `Excel file not found at: ${targetPath}` });
      }
      wb = XLSX.readFile(targetPath);
    }

    const sheet = wb.Sheets[wb.SheetNames[0]];
    const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    const headerRowIdx = matrix.findIndex((r) =>
      Array.isArray(r) && r.some((cell) => normalizeStr(cell) === 'username')
    );
    if (headerRowIdx === -1) {
      return res.status(400).json({ success: false, error: 'Could not find "username" header column in Excel sheet.' });
    }
    const headers = matrix[headerRowIdx].map((h) => String(h || '').trim());
    const rawRows = matrix.slice(headerRowIdx + 1).map((cells) => {
      const obj = {};
      headers.forEach((h, idx) => {
        if (h) obj[h] = cells[idx] ?? '';
      });
      return obj;
    }).filter((r) => String(r.username || '').trim() || String(r.primary_mobile || '').trim());

    // Preload packages, payment methods, and fiscal year for fast matching
    const [allPackages, paymentMethods, fiscalYear] = await Promise.all([
      prisma.packagePrice.findMany({
        where: { ispId, isDeleted: false },
        include: { packagePlanDetails: { select: { id: true, planName: true, planCode: true } } }
      }),
      prisma.billingPaymentMethod.findMany({
        where: { ispId, isEnabled: true }
      }),
      prisma.fiscalYear.findFirst({
        where: { ispId, isEnabled: true },
        orderBy: [{ startDate: 'desc' }]
      })
    ]);

    const pkgLookup = new Map();
    for (const p of allPackages) {
      const dur = normalizeDuration(p.packageDuration || '1 month');
      const names = [
        p.packagePlanDetails?.planName,
        p.packageName
      ].filter(Boolean);
      for (const n of names) {
        const clean = normalizeStr(n);
        const slug = normalizePlanSlug(n);
        pkgLookup.set(`${clean}|${dur}`, p);
        pkgLookup.set(`${slug}|${dur}`, p);
        if (!pkgLookup.has(clean)) pkgLookup.set(clean, p);
        if (!pkgLookup.has(slug)) pkgLookup.set(slug, p);
      }
    }

    const pmLookup = new Map();
    for (const pm of paymentMethods) {
      pmLookup.set(normalizeStr(pm.name), pm);
      pmLookup.set(normalizeStr(pm.code), pm);
    }

    const summary = {
      dryRun,
      totalRows: rawRows.length,
      imported: 0,
      skippedSamePlanAndExpiry: 0,
      notFoundCustomers: 0,
      unmatchedPackages: 0,
      radiusSynced: 0,
      errors: [],
      sampleSkipped: [],
      sampleImported: []
    };

    const now = new Date();
    let radiusClient = null;
    if (!dryRun) {
      try {
        radiusClient = await RadiusClient.create(ispId);
      } catch (rInitErr) {
        console.warn('[TEMP COLLECTION IMPORT] RADIUS client init warning:', rInitErr.message);
      }
    }

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];
      const username = String(row.username || '').trim();
      const mobile = String(row.primary_mobile || '').trim();
      const pkgNameRaw = String(row.Package || '').trim();
      const periodRaw = String(row.Period || '').trim();
      const expiryRaw = row.new_expiry_date;
      const createdRaw = row.created_date;
      const amount = Number(row.invoice_amount || 0);
      const invoiceNumber = String(row.invoice_number || '').trim();
      const receiptNumber = String(row.receipt_number || '').trim();
      const paymentMode = String(row.payment_mode || 'Cash').trim();
      const paymentStatus = String(row.payment || 'Paid').trim().toLowerCase();

      if (!username && !mobile) continue;

      try {
        // 1. Find customer by RADIUS username first, fallback to phone
        let customer = null;
        if (username) {
          customer = await prisma.customer.findFirst({
            where: {
              ispId,
              isDeleted: false,
              connectionUsers: { some: { username: username, isDeleted: false } }
            },
            include: {
              customerSubscriptions: { orderBy: [{ isActive: 'desc' }, { id: 'desc' }], take: 1 },
              connectionUsers: { where: { isDeleted: false }, take: 1 }
            }
          });
        }
        if (!customer && mobile) {
          customer = await prisma.customer.findFirst({
            where: {
              ispId,
              isDeleted: false,
              lead: { phoneNumber: mobile }
            },
            include: {
              customerSubscriptions: { orderBy: [{ isActive: 'desc' }, { id: 'desc' }], take: 1 },
              connectionUsers: { where: { isDeleted: false }, take: 1 }
            }
          });
        }

        if (!customer) {
          summary.notFoundCustomers++;
          continue;
        }

        // 2. Match package price (by exact normalized name or alphanumeric slug + duration)
        const planKey = normalizeStr(pkgNameRaw);
        const slugKey = normalizePlanSlug(pkgNameRaw);
        const durKey = normalizeDuration(periodRaw || '1 month');
        const matchedPkg =
          pkgLookup.get(`${planKey}|${durKey}`) ||
          pkgLookup.get(`${slugKey}|${durKey}`) ||
          pkgLookup.get(planKey) ||
          pkgLookup.get(slugKey) ||
          null;
        if (!matchedPkg) {
          summary.unmatchedPackages++;
          if (summary.errors.length < 30) {
            summary.errors.push(`Unmatched package for ${username}: "${pkgNameRaw}" (${periodRaw})`);
          }
          continue;
        }

        // 3. Parse dates
        const parsedExpiry = parseExcelDate(expiryRaw);
        if (!parsedExpiry) continue;
        const targetExpiry = atPlanBoundary(parsedExpiry);
        const targetExpiryYmd = toYmd(targetExpiry);
        const orderDate = parseExcelDate(createdRaw) || now;

        // 4. Skip if subscriber already has same plan AND same expiration date
        const latestSub = customer.customerSubscriptions?.[0] || null;
        const existingPkgId = latestSub?.package || customer.subscribedPkgId || null;
        const existingExpiryYmd = toYmd(latestSub?.planEnd);

        if (existingPkgId && Number(existingPkgId) === Number(matchedPkg.id) && existingExpiryYmd === targetExpiryYmd) {
          if (!dryRun && syncSkippedRadius) {
            await syncCustomerRadius(prisma, customer.id, {
              planCode: matchedPkg.packagePlanDetails?.planCode || matchedPkg.packagePlanDetails?.planName || null,
              expiration: targetExpiry,
              radiusClient,
              disconnect: targetExpiry > now
            })
              .then((r) => { if (r?.synced) summary.radiusSynced++; })
              .catch((e) => {
                if (summary.errors.length < 30) summary.errors.push(`RADIUS ${username}: ${e.message}`);
              });
          }
          summary.skippedSamePlanAndExpiry++;
          if (summary.sampleSkipped.length < 10) {
            summary.sampleSkipped.push({ username, package: pkgNameRaw, period: periodRaw, expiry: targetExpiryYmd });
          }
          continue;
        }

        if (!dryRun) {
          const isPaid = paymentStatus === 'paid';
          const pm = pmLookup.get(normalizeStr(paymentMode)) || null;
          const planTitle = matchedPkg.packagePlanDetails?.planName || matchedPkg.packageName || pkgNameRaw;
          const durationLabel = matchedPkg.packageDuration || periodRaw || '1 Month';

          // Update or create subscription FIRST so we have a valid subscriptionId for CustomerOrderManagement
          let activeSubId;
          if (latestSub) {
            await prisma.customerSubscription.update({
              where: { id: latestSub.id },
              data: {
                package: matchedPkg.id,
                planStart: orderDate,
                planEnd: targetExpiry,
                isActive: targetExpiry > now,
                isTrial: false,
                graceDaysBalance: 0
              }
            });
            activeSubId = latestSub.id;
          } else {
            const createdSub = await prisma.customerSubscription.create({
              data: {
                customerId: customer.id,
                package: matchedPkg.id,
                planStart: orderDate,
                planEnd: targetExpiry,
                isActive: targetExpiry > now,
                isTrial: false,
                isInvoicing: true
              }
            });
            activeSubId = createdSub.id;
          }

          // Avoid duplicate order if same invoiceId already exists for this customer
          let existingOrder = null;
          if (invoiceNumber) {
            existingOrder = await prisma.customerOrderManagement.findFirst({
              where: { customerId: customer.id, invoiceId: invoiceNumber, isDeleted: false }
            });
          }

          if (!existingOrder) {
            await prisma.customerOrderManagement.create({
              data: {
                customerId: customer.id,
                subscriptionId: activeSubId,
                package: matchedPkg.id,
                fiscalYearId: fiscalYear?.id || undefined,
                invoiceId: invoiceNumber || undefined,
                totalAmount: amount,
                isPaid,
                isActive: true,
                paymentId: receiptNumber || paymentMode,
                paymentMethodId: pm?.id || undefined,
                orderDate,
                packageStart: orderDate,
                packageEnd: targetExpiry,
                items: {
                  create: [
                    {
                      itemName: `Internet (${planTitle} - ${durationLabel})`,
                      referenceId: matchedPkg.referenceId || 'INT-INT',
                      itemPrice: amount
                    }
                  ]
                }
              }
            });
          }

          await prisma.customer.update({
            where: { id: customer.id },
            data: {
              status: targetExpiry > now ? 'ACTIVE' : 'INACTIVE',
              subscribedPkgId: matchedPkg.id,
              isRechargeable: true
            }
          });

          await syncCustomerRadius(prisma, customer.id, {
            planCode: matchedPkg.packagePlanDetails?.planCode || matchedPkg.packagePlanDetails?.planName || null,
            expiration: targetExpiry,
            radiusClient,
            disconnect: targetExpiry > now
          })
            .then((r) => { if (r?.synced) summary.radiusSynced++; })
            .catch((e) => {
              if (summary.errors.length < 30) summary.errors.push(`RADIUS ${username}: ${e.message}`);
            });
        }

        summary.imported++;
        if (summary.sampleImported.length < 10) {
          summary.sampleImported.push({ username, package: pkgNameRaw, period: periodRaw, expiry: targetExpiryYmd, amount });
        }
      } catch (rowErr) {
        if (summary.errors.length < 30) {
          summary.errors.push(`Row ${i + 2} (${username}): ${rowErr.message}`);
        }
      }
    }

    return res.json({ success: true, data: summary });
  } catch (error) {
    console.error('[TEMP COLLECTION IMPORT ERROR]', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}

module.exports = { importTempCollectionExcel };
