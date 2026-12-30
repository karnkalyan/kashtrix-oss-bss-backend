const JSZip = require('jszip');
const PDFDocument = require('pdfkit');
const { formatPaymentModeLabel } = require('../services/accountingInvoice.service');

// Helper to convert JSON data to CSV string
function convertToCSV(data, headers) {
    if (!data || !data.length) return '';
    const headerKeys = Object.keys(headers);
    const headerRow = headerKeys.map(k => `"${headers[k].replace(/"/g, '""')}"`).join(',');
    
    const firstKey = headerKeys[0];
    const hasIspPrepend = data.length > 2 && data[0] && typeof data[0] === 'object' && Object.keys(data[0]).length === 1 && data[0][firstKey] && data[1] && data[1][firstKey] === '';
    
    let ispHeader = '';
    let blankRow = '';
    let dataToProcess = data;
    
    if (hasIspPrepend) {
        ispHeader = `"${data[0][firstKey].replace(/"/g, '""')}"` + ','.repeat(headerKeys.length - 1);
        blankRow = ','.repeat(headerKeys.length - 1);
        dataToProcess = data.slice(2);
    }
    
    const rows = dataToProcess.map(item => {
        return headerKeys.map(key => {
            let val = item[key];
            if (val === null || val === undefined) val = '';
            val = String(val).replace(/"/g, '""');
            return `"${val}"`;
        }).join(',');
    });

    if (hasIspPrepend) {
        return [ispHeader, blankRow, headerRow, ...rows].join('\r\n');
    }
    return [headerRow, ...rows].join('\r\n');
}

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function getExcelColumnName(index) {
    let name = '';
    let current = index + 1;

    while (current > 0) {
        const remainder = (current - 1) % 26;
        name = String.fromCharCode(65 + remainder) + name;
        current = Math.floor((current - 1) / 26);
    }

    return name;
}

async function buildXlsxBuffer(rows) {
    const zip = new JSZip();
    const worksheetRows = rows.map((row, rowIndex) => {
        const cells = row.map((value, colIndex) => {
            const cellRef = `${getExcelColumnName(colIndex)}${rowIndex + 1}`;
            return `<c r="${cellRef}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`;
        }).join('');

        return `<row r="${rowIndex + 1}">${cells}</row>`;
    }).join('');

    zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`);
    zip.folder('_rels').file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`);
    zip.folder('xl').file('workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets>
</workbook>`);
    zip.folder('xl').folder('_rels').file('workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`);
    zip.folder('xl').folder('worksheets').file('sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${worksheetRows}</sheetData>
</worksheet>`);

    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Helper to send Excel response
async function sendExcelResponse(res, filename, data, headers) {
    const headerKeys = Object.keys(headers);
    const firstKey = headerKeys[0];
    const hasIspPrepend = data.length > 2 && data[0] && typeof data[0] === 'object' && Object.keys(data[0]).length === 1 && data[0][firstKey] && data[1] && data[1][firstKey] === '';
    
    let rows = [];
    let dataToProcess = data;
    
    if (hasIspPrepend) {
        // Row 1: ISP Header
        const firstRow = Array(headerKeys.length).fill('');
        firstRow[0] = data[0][firstKey];
        rows.push(firstRow);
        
        // Row 2: Blank Row
        rows.push(Array(headerKeys.length).fill(''));
        
        dataToProcess = data.slice(2);
    }
    
    // Table Headers Row
    rows.push(headerKeys.map(key => headers[key]));
    
    // Data Rows
    dataToProcess.forEach(item => {
        rows.push(headerKeys.map(key => item[key]));
    });
    
    const buffer = await buildXlsxBuffer(rows);
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
    res.send(buffer);
}

// Helper to generate PDF using pdfkit
async function getIspInfo(req) {
    if (!req?.ispId) return null;
    return req.prisma.iSP.findUnique({
        where: { id: Number(req.ispId) },
        select: { companyName: true, name: true, address: true, phoneNumber: true, masterEmail: true, panNo: true }
    }).catch(() => null);
}

function formatIspHeader(isp) {
    if (!isp) return '';
    const parts = [
        isp.companyName || isp.name,
        isp.address,
        isp.phoneNumber ? `Tel: ${isp.phoneNumber}` : null,
        isp.masterEmail ? `Email: ${isp.masterEmail}` : null,
        isp.panNo ? `PAN: ${isp.panNo}` : null
    ].filter(Boolean);
    return parts.join(' | ');
}

function withIspRows(reportData, headers, isp) {
    const firstKey = Object.keys(headers)[0];
    if (!firstKey || !isp) return reportData;
    return [
        { [firstKey]: formatIspHeader(isp) },
        { [firstKey]: '' },
        ...reportData
    ];
}

function sendPDFResponse(res, title, data, headers, isp) {
    const margin = 24;
    const doc = new PDFDocument({ margin, size: 'A4', layout: 'landscape' });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_report.pdf"`);

    doc.pipe(res);

    const pageWidth = doc.page.width;   // ~841.89
    const pageHeight = doc.page.height; // ~595.28
    const tableWidth = pageWidth - margin * 2;
    const pageBottomY = pageHeight - margin - 10;

    // Document Header
    if (isp) {
        doc.fillColor('#0f172a').fontSize(14).font('Helvetica-Bold').text(isp.companyName || isp.name || 'ISP', { align: 'center' });
        const ispSub = [isp.address, isp.phoneNumber ? `Tel: ${isp.phoneNumber}` : null, isp.masterEmail ? `Email: ${isp.masterEmail}` : null, isp.panNo ? `PAN: ${isp.panNo}` : null].filter(Boolean).join('  |  ');
        if (ispSub) {
            doc.fillColor('#475569').fontSize(8.5).font('Helvetica').text(ispSub, { align: 'center' });
        }
        doc.moveDown(0.4);
    }
    doc.fillColor('#0f172a').fontSize(16).font('Helvetica-Bold').text(title, { align: 'center' });
    doc.fillColor('#475569').fontSize(8.5).font('Helvetica').text(`Generated on: ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu' })}`, { align: 'center' });
    doc.moveDown(1);

    const keys = Object.keys(headers || {});
    const colCount = Math.max(1, keys.length);
    const cellPadding = colCount >= 13 ? 3 : 5;

    // Responsive font sizing so wide tables (14-18 columns) stay crisp and readable without overlap
    const headerFontSize = colCount >= 14 ? 7 : (colCount >= 10 ? 7.5 : 9);
    const bodyFontSize = colCount >= 14 ? 6.5 : (colCount >= 10 ? 7 : 8);

    // Proportional column widths based on header & sample values
    const sampleRows = (data || []).slice(0, 60);
    const weights = keys.map((key) => {
        const headerLen = String(headers[key] ?? key).length;
        let maxValLen = 0;
        for (const row of sampleRows) {
            const valStr = row && row[key] !== null && row[key] !== undefined ? String(row[key]) : '';
            if (valStr.length > maxValLen) maxValLen = valStr.length;
        }
        const effectiveLen = Math.max(headerLen * 0.9, Math.min(34, maxValLen * 0.85));
        return Math.max(6, Math.min(36, effectiveLen));
    });
    const totalWeight = weights.reduce((a, b) => a + b, 0) || colCount;
    const colWidths = weights.map((w) => (w / totalWeight) * tableWidth);
    const colOffsets = [];
    let runningX = margin;
    for (let i = 0; i < colWidths.length; i++) {
        colOffsets.push(runningX);
        runningX += colWidths[i];
    }
    const cellWidths = colWidths.map((w) => Math.max(16, w - cellPadding));

    const drawTableHeader = (yPos) => {
        doc.font('Helvetica-Bold').fontSize(headerFontSize);
        let maxHeaderHeight = headerFontSize + 4;
        keys.forEach((key, i) => {
            const label = String(headers[key] ?? key).replace(/\u2192/g, '->');
            const h = doc.heightOfString(label, { width: cellWidths[i] });
            if (h > maxHeaderHeight) maxHeaderHeight = h;
        });

        const bandHeight = maxHeaderHeight + 8;
        doc.save();
        doc.rect(margin, yPos, tableWidth, bandHeight).fill('#f1f5f9');
        doc.restore();

        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(headerFontSize);
        keys.forEach((key, i) => {
            const label = String(headers[key] ?? key).replace(/\u2192/g, '->');
            doc.text(label, colOffsets[i] + 2, yPos + 4, {
                width: cellWidths[i],
                lineBreak: true
            });
        });

        const lineY = yPos + bandHeight;
        doc.save();
        doc.moveTo(margin, lineY).lineTo(margin + tableWidth, lineY).strokeColor('#334155').lineWidth(0.8).stroke();
        doc.restore();

        doc.y = lineY + 5;
    };

    drawTableHeader(doc.y);

    // Draw Rows
    doc.font('Helvetica').fontSize(bodyFontSize).fillColor('#1e293b');
    (data || []).forEach((item) => {
        doc.font('Helvetica').fontSize(bodyFontSize);
        let maxHeight = bodyFontSize + 4;
        const values = keys.map((key, i) => {
            const rawVal = item && item[key] !== null && item[key] !== undefined ? String(item[key]) : '';
            const val = rawVal.replace(/\u2192/g, '->');
            const h = doc.heightOfString(val, { width: cellWidths[i] });
            if (h > maxHeight) maxHeight = h;
            return val;
        });

        if (doc.y + maxHeight + 8 > pageBottomY) {
            doc.addPage({ margin, size: 'A4', layout: 'landscape' });
            if (isp) {
                doc.fillColor('#0f172a').fontSize(10).font('Helvetica-Bold').text(`${isp.companyName || isp.name || 'ISP'} - ${title}`, { align: 'center' });
                doc.moveDown(0.4);
            }
            drawTableHeader(doc.y);
            doc.font('Helvetica').fontSize(bodyFontSize).fillColor('#1e293b');
        }

        const currentY = doc.y;
        keys.forEach((key, i) => {
            doc.text(values[i], colOffsets[i] + 2, currentY, {
                width: cellWidths[i],
                lineBreak: true
            });
        });

        const dividerY = currentY + maxHeight + 3;
        doc.save();
        doc.moveTo(margin, dividerY).lineTo(margin + tableWidth, dividerY).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
        doc.restore();
        doc.y = dividerY + 4;
    });

    doc.end();
}

/**
 * Tasks Report
 */
async function getTasksReport(req, res, next) {
    try {
        const { status, priority, assignedToId, branchId, startDate, endDate, format } = req.query;
        const ispId = req.ispId;

        const where = {
            ispId,
            ...(status ? { status } : {}),
            ...(priority ? { priority } : {}),
            ...(assignedToId ? { assignedToId: parseInt(assignedToId) } : {}),
            ...(branchId ? { branchId: parseInt(branchId) } : {}),
            ...(startDate || endDate ? {
                createdAt: {
                    ...(startDate ? { gte: new Date(startDate) } : {}),
                    ...(endDate ? { lte: new Date(endDate) } : {})
                }
            } : {})
        };

        const tasks = await req.prisma.task.findMany({
            where,
            include: {
                assignedTo: { select: { name: true } },
                createdBy: { select: { name: true } },
                customer: { select: { customerUniqueId: true } },
                branch: { select: { name: true } }
            },
            orderBy: { createdAt: 'desc' }
        });

        const reportData = tasks.map(t => ({
            id: t.id,
            title: t.title,
            status: t.status,
            priority: t.priority,
            assignedTo: t.assignedTo?.name || 'Unassigned',
            createdBy: t.createdBy?.name || 'System',
            customer: t.customer?.customerUniqueId || 'N/A',
            branch: t.branch?.name || 'N/A',
            workingDuration: t.workingDuration ? `${Math.round(t.workingDuration / 60)} mins` : '0 mins',
            totalDuration: t.totalDuration ? `${Math.round(t.totalDuration / 60)} mins` : '0 mins',
            createdAt: t.createdAt.toLocaleDateString()
        }));

        const headers = {
            id: 'Task ID',
            title: 'Title',
            status: 'Status',
            priority: 'Priority',
            assignedTo: 'Assigned To',
            createdBy: 'Created By',
            customer: 'Customer ID',
            branch: 'Branch',
            workingDuration: 'Working Time',
            totalDuration: 'Total Time',
            createdAt: 'Created Date'
        };

        return exportRows(req, res, 'Tasks Enhancement Report', 'tasks_report', reportData, headers);
    } catch (err) {
        next(err);
    }
}

/**
 * Tickets Report
 */
async function getTicketsReport(req, res, next) {
    try {
        const { status, priority, category, branchId, startDate, endDate, format } = req.query;
        const ispId = req.ispId;

        const where = {
            ispId,
            isDeleted: false,
            ...(status ? { status } : {}),
            ...(priority ? { priority } : {}),
            ...(category ? { category } : {}),
            ...(branchId ? { branchId: parseInt(branchId) } : {}),
            ...(startDate || endDate ? {
                createdAt: {
                    ...(startDate ? { gte: new Date(startDate) } : {}),
                    ...(endDate ? { lte: new Date(endDate) } : {})
                }
            } : {})
        };

        const tickets = await req.prisma.ticket.findMany({
            where,
            include: {
                assignedTo: { select: { name: true } },
                customer: { select: { customerUniqueId: true } },
                branch: { select: { name: true } }
            },
            orderBy: { createdAt: 'desc' }
        });

        const reportData = tickets.map(t => ({
            ticketNumber: t.ticketNumber,
            title: t.title,
            status: t.status,
            priority: t.priority,
            category: t.category,
            assignedTo: t.assignedTo?.name || 'Unassigned',
            customer: t.customer?.customerUniqueId || 'N/A',
            branch: t.branch?.name || 'N/A',
            createdAt: t.createdAt.toLocaleDateString(),
            resolvedAt: t.resolvedAt ? t.resolvedAt.toLocaleDateString() : 'Pending'
        }));

        const headers = {
            ticketNumber: 'Ticket #',
            title: 'Title',
            status: 'Status',
            priority: 'Priority',
            category: 'Category',
            assignedTo: 'Assigned User',
            customer: 'Customer ID',
            branch: 'Branch',
            createdAt: 'Created At',
            resolvedAt: 'Resolved At'
        };

        return exportRows(req, res, 'Tickets Report', 'tickets_report', reportData, headers);
    } catch (err) {
        next(err);
    }
}

/**
 * Bulk Inventory Report
 */
async function getInventoryReport(req, res, next) {
    try {
        const { search, format } = req.query;
        const ispId = req.ispId;

        const where = {
            ispId,
            ...(search ? { name: { contains: search } } : {})
        };

        const inventory = await req.prisma.bulkInventory.findMany({
            where,
            orderBy: { name: 'asc' }
        });

        const reportData = inventory.map(item => ({
            name: item.name,
            unit: item.unit,
            totalQuantity: item.totalQuantity,
            availableQuantity: item.availableQuantity,
            assignedQuantity: item.assignedQuantity,
            usedQuantity: item.usedQuantity
        }));

        const headers = {
            name: 'Item Name',
            unit: 'Unit',
            totalQuantity: 'Total Qty',
            availableQuantity: 'Available Qty',
            assignedQuantity: 'Assigned Qty',
            usedQuantity: 'Used Qty'
        };

        return exportRows(req, res, 'Bulk Stock Inventory Report', 'inventory_report', reportData, headers);
    } catch (err) {
        next(err);
    }
}

/**
 * Fiber Cable Drums Report
 */
async function getDrumsReport(req, res, next) {
    try {
        const { search, status, format } = req.query;

        const where = {
            ...(status ? { status } : {}),
            ...(search ? {
                OR: [
                    { serialNumber: { contains: search } },
                    { drumType: { contains: search } },
                    { fiberType: { contains: search } }
                ]
            } : {})
        };

        const drums = await req.prisma.drum.findMany({
            where,
            orderBy: { createdAt: 'desc' }
        });

        const reportData = drums.map(d => ({
            serialNumber: d.serialNumber,
            drumType: d.drumType,
            fiberType: d.fiberType,
            capacity: `${d.capacity}m`,
            totalLength: `${d.totalLength}m`,
            assignedLength: `${d.assignedLength}m`,
            usedLength: `${d.usedLength}m`,
            remainingLength: `${d.remainingLength}m`,
            status: d.status,
            manufacturer: d.manufacturer || 'Unknown'
        }));

        const headers = {
            serialNumber: 'Serial #',
            drumType: 'Drum Type',
            fiberType: 'Fiber Type',
            capacity: 'Capacity',
            totalLength: 'Total Length',
            assignedLength: 'Assigned Length',
            usedLength: 'Used Length',
            remainingLength: 'Remaining Length',
            status: 'Status',
            manufacturer: 'Manufacturer'
        };

        return exportRows(req, res, 'Fiber Cable Drums Report', 'drums_report', reportData, headers);
    } catch (err) {
        next(err);
    }
}

/**
 * User Performance Report
 */
async function getUsersPerformanceReport(req, res, next) {
    try {
        const { branchId, format } = req.query;
        const ispId = req.ispId;

        const where = {
            ispId,
            isDeleted: false,
            NOT: [
                { email: { endsWith: '@customer.portal' } },
                { role: { is: { name: 'Customer' } } }
            ],
            ...(branchId ? {
                OR: [
                    { branchId: parseInt(branchId) },
                    { userBranches: { some: { branchId: parseInt(branchId) } } }
                ]
            } : {})
        };

        const users = await req.prisma.user.findMany({
            where,
            include: {
                role: { select: { name: true } },
                assignedTasks: { select: { status: true } },
                assignedTickets: { select: { status: true } }
            }
        });

        const reportData = users.map(u => {
            const tasksTotal = u.assignedTasks.length;
            const tasksCompleted = u.assignedTasks.filter(t => t.status === 'COMPLETED').length;
            const tasksActive = u.assignedTasks.filter(t => ['IN_PROGRESS', 'ACCEPTED'].includes(t.status)).length;
            
            const ticketsTotal = u.assignedTickets.length;
            const ticketsResolved = u.assignedTickets.filter(t => ['RESOLVED', 'CLOSED'].includes(t.status)).length;

            return {
                name: u.name || 'Unnamed',
                email: u.email,
                role: u.role?.name || 'N/A',
                tasksTotal,
                tasksCompleted,
                tasksActive,
                ticketsTotal,
                ticketsResolved
            };
        });

        const headers = {
            name: 'User Name',
            email: 'Email Address',
            role: 'Role',
            tasksTotal: 'Total Tasks',
            tasksCompleted: 'Tasks Completed',
            tasksActive: 'Active Tasks',
            ticketsTotal: 'Total Tickets',
            ticketsResolved: 'Tickets Resolved'
        };

        return exportRows(req, res, 'User Productivity Performance Report', 'users_performance_report', reportData, headers);
    } catch (err) {
        next(err);
    }
}

/**
 * Branch Statistics Report
 */
async function getBranchesReport(req, res, next) {
    try {
        const { format } = req.query;
        const ispId = req.ispId;

        const branches = await req.prisma.branch.findMany({
            where: { ispId, isActive: true },
            include: {
                customers: { where: { isDeleted: false, status: 'active' } },
                tasks: true,
                tickets: true
            }
        });

        const reportData = branches.map(b => ({
            name: b.name,
            code: b.code,
            customersCount: b.customers.length,
            tasksCount: b.tasks.length,
            tasksCompleted: b.tasks.filter(t => t.status === 'COMPLETED').length,
            ticketsCount: b.tickets.length,
            ticketsClosed: b.tickets.filter(t => ['RESOLVED', 'CLOSED'].includes(t.status)).length
        }));

        const headers = {
            name: 'Branch Name',
            code: 'Branch Code',
            customersCount: 'Active Customers',
            tasksCount: 'Total Tasks',
            tasksCompleted: 'Completed Tasks',
            ticketsCount: 'Total Tickets',
            ticketsClosed: 'Tickets Closed/Resolved'
        };

        return exportRows(req, res, 'Branch Performance Statistics Report', 'branches_report', reportData, headers);
    } catch (err) {
        next(err);
    }
}

async function getOverviewReport(req, res, next) {
    try {
        const ispId = req.ispId;
        const [isp, totalLeads, totalCustomers, activeCustomers, inactiveCustomers, expiredSubscriptions, inventoryItems, openTickets, pendingTasks] = await Promise.all([
            getIspInfo(req),
            req.prisma.lead.count({ where: { ispId, isDeleted: false } }),
            req.prisma.customer.count({ where: { ispId, isDeleted: false } }),
            req.prisma.customer.count({ where: { ispId, isDeleted: false, status: 'active' } }),
            req.prisma.customer.count({ where: { ispId, isDeleted: false, status: { not: 'active' } } }),
            req.prisma.customerSubscription.count({ where: { isActive: true, planEnd: { lt: new Date() }, customer: { ispId, isDeleted: false } } }),
            req.prisma.InventoryItem.count({ where: { ispId } }),
            req.prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
            req.prisma.task.count({ where: { ispId, status: { in: ['PENDING', 'ACCEPTED', 'IN_PROGRESS', 'ON_HOLD'] } } })
        ]);

        res.json({
            success: true,
            isp,
            data: {
                totalLeads,
                totalCustomers,
                activeCustomers,
                inactiveCustomers,
                expiredSubscriptions,
                inventoryItems,
                openTickets,
                pendingTasks
            }
        });
    } catch (err) {
        next(err);
    }
}

function isSuperAdminRole(req) {
    if (req.user?.isPlatformSuperAdmin) return true;
    const roleStr = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
    return ['super_admin', 'super admin', 'superadmin'].includes(roleStr);
}

function getPermittedReportColumns(req, reportKeyOverride = null) {
    if (req.user?.isPlatformSuperAdmin) return null;
    const reportKey = reportKeyOverride || req.reportKey;
    const cols = req.platformCustomization?.reportColumns?.[reportKey];
    return Array.isArray(cols) && cols.length > 0 ? cols : null;
}

async function exportRows(req, res, title, filename, reportData, headers) {
    const isp = await getIspInfo(req);
    const format = req.query.format;
    let safeHeaders = headers || {};
    let safeData = Array.isArray(reportData) ? reportData : [];

    const allowedCols = getPermittedReportColumns(req);
    if (allowedCols) {
        const allowedSet = new Set(allowedCols);
        const filteredEntries = Object.entries(safeHeaders).filter(([k]) => allowedSet.has(k));
        if (filteredEntries.length > 0) {
            safeHeaders = Object.fromEntries(filteredEntries);
            const activeKeys = new Set(Object.keys(safeHeaders));
            safeData = safeData.map((row) => {
                if (!row || typeof row !== 'object') return row;
                const copy = {};
                for (const key of activeKeys) {
                    if (Object.prototype.hasOwnProperty.call(row, key)) copy[key] = row[key];
                }
                return copy;
            });
        }
    }

    if (format && format !== 'json' && !isSuperAdminRole(req)) {
        safeHeaders = Object.fromEntries(
            Object.entries(safeHeaders).filter(([k]) => !['phone', 'phoneNumber', 'mobile', 'primaryMobile'].includes(k))
        );
        safeData = safeData.map(row => {
            if (!row || typeof row !== 'object') return row;
            const copy = { ...row };
            delete copy.phone;
            delete copy.phoneNumber;
            delete copy.mobile;
            delete copy.primaryMobile;
            return copy;
        });
    }
    if (format === 'csv') {
        const csv = convertToCSV(withIspRows(safeData, safeHeaders, isp), safeHeaders);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
        return res.send(csv);
    }
    if (format === 'excel' || format === 'xlsx') {
        return await sendExcelResponse(res, filename, withIspRows(safeData, safeHeaders, isp), safeHeaders);
    }
    if (format === 'pdf') {
        return sendPDFResponse(res, title, safeData, safeHeaders, isp);
    }
    return res.json({ isp, data: safeData, allowedColumns: allowedCols });
}

async function getLeadsReport(req, res, next) {
    try {
        const { status, startDate, endDate, branchId } = req.query;
        const where = {
            ispId: req.ispId,
            isDeleted: false,
            ...(status ? { status } : {}),
            ...(branchId ? { branchId: Number(branchId) } : {}),
            ...(startDate || endDate ? { createdAt: { ...(startDate ? { gte: new Date(startDate) } : {}), ...(endDate ? { lte: new Date(endDate) } : {}) } } : {})
        };
        const leads = await req.prisma.lead.findMany({
            where,
            include: { branch: { select: { name: true } }, assignedUser: { select: { name: true } } },
            orderBy: { createdAt: 'desc' }
        });
        const data = leads.map(lead => ({
            id: lead.id,
            firstName: lead.firstName || '',
            middleName: lead.middleName || '',
            lastName: lead.lastName || '',
            name: [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' '),
            phone: lead.phoneNumber || '',
            email: lead.email || '',
            status: lead.status,
            source: lead.source || '',
            branch: lead.branch?.name || 'N/A',
            assignedTo: lead.assignedUser?.name || 'Unassigned',
            createdAt: lead.createdAt?.toLocaleDateString()
        }));
        return exportRows(req, res, 'Leads Report', 'leads_report', data, {
            id: 'Lead ID',
            firstName: 'First Name',
            middleName: 'Middle Name',
            lastName: 'Last Name',
            name: 'Name',
            phone: 'Phone',
            email: 'Email',
            status: 'Status',
            source: 'Source',
            branch: 'Branch',
            assignedTo: 'Assigned To',
            createdAt: 'Created Date'
        });
    } catch (err) {
        next(err);
    }
}

async function getCustomersReport(req, res, next) {
    try {
        const { status, branchId } = req.query;
        const where = {
            ispId: req.ispId,
            isDeleted: false,
            ...(status ? { status } : {}),
            ...(branchId ? { branchId: Number(branchId) } : {})
        };
        const customers = await req.prisma.customer.findMany({
            where,
            include: {
                branch: { select: { name: true } },
                subBranch: { select: { name: true } },
                lead: { select: { firstName: true, middleName: true, lastName: true, email: true, phoneNumber: true, address: true, street: true, district: true } },
                connectionUsers: { where: { isDeleted: false } }
            },
            orderBy: { createdAt: 'desc' }
        });
        const data = customers.map(customer => ({
            id: customer.customerUniqueId || customer.id,
            firstName: customer.lead?.firstName || '',
            middleName: customer.lead?.middleName || '',
            lastName: customer.lead?.lastName || '',
            name: customer.lead ? [customer.lead.firstName, customer.lead.middleName, customer.lead.lastName].filter(Boolean).join(' ') : `Customer ${customer.id}`,
            username: customer.connectionUsers?.map(user => user.username).join(', ') || '',
            phone: customer.lead?.phoneNumber || '',
            address: [customer.lead?.address, customer.lead?.street, customer.lead?.district].filter(Boolean).join(', ') || '',
            email: customer.lead?.email || '',
            status: customer.status,
            branch: customer.subBranch?.name || customer.branch?.name || 'N/A',
            createdAt: customer.createdAt?.toLocaleDateString()
        }));
        return exportRows(req, res, 'Customers Report', 'customers_report', data, {
            id: 'Customer ID',
            firstName: 'First Name',
            middleName: 'Middle Name',
            lastName: 'Last Name',
            name: 'Name',
            username: 'Radius Username',
            phone: 'Phone',
            address: 'Address',
            email: 'Email',
            status: 'Status',
            branch: 'Branch',
            createdAt: 'Created Date'
        });
    } catch (err) {
        next(err);
    }
}

async function getYeastarLogsReport(req, res, next) {
    try {
        const logs = await req.prisma.serviceLog.findMany({
            where: { ispId: req.ispId, serviceCode: { in: ['YEASTAR', 'YEASTER'] } },
            orderBy: { createdAt: 'desc' },
            take: 1000
        });
        const data = logs.map(log => ({
            id: log.id,
            operation: log.operation,
            status: log.status,
            message: log.message || '',
            duration: log.duration || '',
            createdAt: log.createdAt?.toLocaleString()
        }));
        return exportRows(req, res, 'Yeastar Logs Report', 'yeastar_logs_report', data, {
            id: 'ID',
            operation: 'Operation',
            status: 'Status',
            message: 'Message',
            duration: 'Duration ms',
            createdAt: 'Created At'
        });
    } catch (err) {
        next(err);
    }
}

async function getAsteriskLogsReport(req, res, next) {
    try {
        const logs = await req.prisma.asteriskCallLog.findMany({
            where: { ispId: req.ispId },
            orderBy: [{ startTime: 'desc' }, { createdAt: 'desc' }],
            take: 1000
        });
        const data = logs.map(log => ({
            id: log.id,
            caller: log.caller || '',
            called: log.called || '',
            direction: log.direction || '',
            duration: log.duration || 0,
            status: log.status || '',
            trunk: log.trunkname || '',
            startTime: log.startTime?.toLocaleString() || ''
        }));
        return exportRows(req, res, 'Asterisk Logs Report', 'asterisk_logs_report', data, {
            id: 'ID',
            caller: 'Caller',
            called: 'Called',
            direction: 'Direction',
            duration: 'Duration',
            status: 'Status',
            trunk: 'Trunk',
            startTime: 'Start Time'
        });
    } catch (err) {
        next(err);
    }
}

async function getSmsLogsReport(req, res, next) {
    try {
        const { status, startDate, endDate, userId } = req.query;

        const where = {
            campaign: { ispId: req.ispId }
        };

        if (status && status !== 'ALL') {
            where.status = status;
        }

        if (startDate || endDate) {
            where.createdAt = {};
            if (startDate) {
                where.createdAt.gte = new Date(startDate);
            }
            if (endDate) {
                const end = new Date(endDate);
                end.setHours(23, 59, 59, 999);
                where.createdAt.lte = end;
            }
        }

        if (userId && userId !== 'ALL') {
            const parsedUserId = parseInt(userId);
            // Fetch all lead IDs assigned to this user
            const userLeads = await req.prisma.lead.findMany({
                where: { assignedUserId: parsedUserId, isDeleted: false, ispId: req.ispId },
                select: { id: true }
            });
            const leadIds = userLeads.map(l => l.id);

            // Fetch all customer IDs whose leads are assigned to this user
            const userCustomers = await req.prisma.customer.findMany({
                where: { lead: { assignedUserId: parsedUserId }, isDeleted: false, ispId: req.ispId },
                select: { id: true }
            });
            const customerIds = userCustomers.map(c => c.id);

            where.OR = [
                { recipientType: 'lead', recipientId: { in: leadIds } },
                { recipientType: 'customer', recipientId: { in: customerIds } }
            ];
        }

        const logs = await req.prisma.smsCampaignLog.findMany({
            where,
            include: { campaign: { select: { provider: true, recipientType: true, status: true } } },
            orderBy: { createdAt: 'desc' }
        });

        // Fetch lead and customer details to find middle names and assigned users
        const leadIds = logs.filter(l => l.recipientType === 'lead' && l.recipientId).map(l => l.recipientId);
        const customerIds = logs.filter(l => l.recipientType === 'customer' && l.recipientId).map(l => l.recipientId);

        const [leads, customers] = await Promise.all([
            req.prisma.lead.findMany({
                where: { id: { in: leadIds } },
                select: {
                    id: true,
                    firstName: true,
                    middleName: true,
                    lastName: true,
                    assignedUser: { select: { name: true } }
                }
            }),
            req.prisma.customer.findMany({
                where: { id: { in: customerIds } },
                select: {
                    id: true,
                    lead: {
                        select: {
                            firstName: true,
                            middleName: true,
                            lastName: true,
                            assignedUser: { select: { name: true } }
                        }
                    }
                }
            })
        ]);

        const leadMap = new Map(leads.map(l => [l.id, l]));
        const customerMap = new Map(customers.map(c => [c.id, c]));

        const data = logs.map(log => {
            let firstName = '';
            let middleName = '';
            let lastName = '';
            let assignedUser = 'Unassigned';

            if (log.recipientType === 'lead') {
                const lead = leadMap.get(log.recipientId);
                if (lead) {
                    firstName = lead.firstName || '';
                    middleName = lead.middleName || '';
                    lastName = lead.lastName || '';
                    assignedUser = lead.assignedUser?.name || 'Unassigned';
                }
            } else if (log.recipientType === 'customer') {
                const customer = customerMap.get(log.recipientId);
                if (customer && customer.lead) {
                    firstName = customer.lead.firstName || '';
                    middleName = customer.lead.middleName || '';
                    lastName = customer.lead.lastName || '';
                    assignedUser = customer.lead.assignedUser?.name || 'Unassigned';
                }
            }

            const constructedName = [firstName, middleName, lastName].filter(Boolean).join(' ') || log.name || '';

            return {
                id: log.id,
                provider: log.provider || log.campaign?.provider || '',
                recipient: log.phone || '',
                fullName: constructedName,
                assignedTo: assignedUser,
                status: log.status,
                message: log.recipientType || log.campaign?.recipientType || '',
                error: log.errorMessage || '',
                createdAt: log.createdAt?.toLocaleString()
            };
        });

        // Also include automated/event SMS logs via Prisma Client
        try {
            const notifWhere = {
                ispId: Number(req.ispId),
                channel: 'SMS',
                ...(status && status !== 'ALL' ? { status: String(status).toUpperCase() } : {})
            };
            if (startDate || endDate) {
                notifWhere.sentAt = {};
                if (startDate) notifWhere.sentAt.gte = new Date(startDate);
                if (endDate) {
                    const end = new Date(endDate);
                    end.setHours(23, 59, 59, 999);
                    notifWhere.sentAt.lte = end;
                }
            }
            const autoRows = await req.prisma.customerNotificationLog.findMany({
                where: notifWhere,
                orderBy: { id: 'desc' },
                take: 500
            });
            const autoCustIds = [...new Set(autoRows.map((ar) => ar.customerId).filter(Boolean))];
            const autoCustomers = autoCustIds.length
                ? await req.prisma.customer.findMany({
                      where: { id: { in: autoCustIds } },
                      select: { id: true, customerUniqueId: true, lead: { select: { firstName: true, lastName: true } } }
                  })
                : [];
            const autoCustMap = new Map(autoCustomers.map((c) => [c.id, c]));
            for (const ar of autoRows) {
                const c = autoCustMap.get(ar.customerId);
                data.push({
                    id: `AUTO-${ar.id}`,
                    provider: `AUTO (${ar.eventKey})`,
                    recipient: ar.recipient || '',
                    fullName: `${c?.lead?.firstName || ''} ${c?.lead?.lastName || ''}`.trim() || c?.customerUniqueId || '',
                    assignedTo: 'Automated Event',
                    status: ar.status || 'SENT',
                    message: ar.message || '',
                    error: ar.status === 'FAILED' ? (ar.providerResponse || '') : '',
                    createdAt: ar.sentAt ? new Date(ar.sentAt).toLocaleString() : ''
                });
            }
        } catch {
            // Ignore if customerNotificationLog is unavailable
        }

        let reportTitle = 'SMS Logs Report';
        if (userId && userId !== 'ALL') {
            const user = await req.prisma.user.findUnique({
                where: { id: parseInt(userId) },
                select: { name: true }
            });
            if (user) {
                reportTitle += ` - Filtered by Assigned User: ${user.name}`;
            }
        }

        return exportRows(req, res, reportTitle, 'sms_logs_report', data, {
            id: 'ID',
            provider: 'Provider',
            recipient: 'Recipient Phone',
            fullName: 'Full Name',
            assignedTo: 'Assigned User',
            status: 'Status',
            message: 'Recipient Type',
            error: 'Error Message',
            createdAt: 'Created At'
        });
    } catch (err) {
        next(err);
    }
}

async function getExternalPaymentsReport(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const { startDate, endDate, status, branchId } = req.query;

        const where = { ispId };
        if (status && status !== 'ALL') {
            where.status = String(status).trim().toUpperCase();
        }
        if (branchId && branchId !== 'ALL') {
            where.branchId = parseInt(branchId);
        }
        if (startDate || endDate) {
            where.createdAt = {};
            if (startDate) where.createdAt.gte = new Date(startDate);
            if (endDate) {
                const end = new Date(endDate);
                end.setHours(23, 59, 59, 999);
                where.createdAt.lte = end;
            }
        }

        const rows = await req.prisma.externalPayment.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            include: {
                customer: {
                    include: {
                        lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, address: true, street: true, district: true } }
                    }
                }
            }
        });

        const data = rows.map(r => {
            const lead = r.customer?.lead;
            const customerName = lead
                ? [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' ').trim()
                : (r.packageDetails?.reason || '');
            return {
                id: r.id,
                transactionCode: r.transactionCode || '',
                referenceCode: r.referenceCode || '',
                orderId: r.orderId || '',
                requestId: r.requestId || '',
                username: r.username || '',
                customerUniqueId: r.customerUniqueId || '',
                customerName,
                phone: lead?.phoneNumber || '',
                address: [lead?.address, lead?.street, lead?.district].filter(Boolean).join(', ') || '',
                paymentMode: r.paymentMode || '',
                packageDuration: r.packageDuration || '',
                amount: Number(r.amount || 0).toFixed(2),
                status: r.status || '',
                errorReason: r.packageDetails?.error || r.packageDetails?.reason || '',
                paidAt: r.paidAt ? new Date(r.paidAt).toLocaleString() : '',
                createdAt: r.createdAt ? new Date(r.createdAt).toLocaleString() : ''
            };
        });

        return exportRows(req, res, 'External Payments Report', 'external_payments_report', data, {
            id: 'ID',
            transactionCode: 'Transaction Code',
            referenceCode: 'Reference Code',
            orderId: 'Order ID',
            requestId: 'Request Lookup ID',
            username: 'Username',
            customerUniqueId: 'Customer ID',
            customerName: 'Customer Name',
            phone: 'Phone',
            address: 'Address',
            paymentMode: 'Payment Mode',
            packageDuration: 'Duration',
            amount: 'Amount (NPR)',
            status: 'Status',
            errorReason: 'Error / Reason',
            paidAt: 'Paid At',
            createdAt: 'Created At'
        });
    } catch (err) {
        next(err);
    }
}

/**
 * 13. Collection & Recharge Report (Interactive JSON + CSV / Excel / PDF Export)
 * Supports date-wise filtering (today / custom range), Organization, Sub-Branch,
 * Company Direct vs Org/Branch scope, Plan, Package, New vs Renew, Paid vs Credit,
 * Payment Mode, Account Sync status, Category (Internet / Non-Billable / Cancelled),
 * and multi-dimensional summary breakdowns.
 */
async function getCollectionsReport(req, res, next) {
    try {
        const prisma = req.prisma;
        const ispId = Number(req.ispId);
        const {
            format = 'json',
            startDate,
            endDate,
            dateField = 'orderDate',
            category = 'all', // all | internet | non_billable | cancelled
            companyScope = 'all', // all | company_direct | org_branch
            organizationId = 'ALL',
            branchId = 'ALL',
            planId = 'ALL',
            packageId = 'ALL',
            orderType = 'ALL', // ALL | NEW | RENEW
            paymentStatus = 'ALL', // ALL | PAID | CREDIT
            paymentMode = 'ALL',
            accountSync = 'ALL', // ALL | SENT | NOT_SENT
            search = '',
            withItems = 'false',
            page = '1',
            limit = '25'
        } = req.query || {};

        const exportFormat = String(format || 'json').trim().toLowerCase();
        if (exportFormat !== 'json') {
            const roleStr = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
            const isAdmin = Boolean(req.user?.isPlatformSuperAdmin) || ['administrator', 'admin', 'isp_admin', 'super_admin', 'super admin', 'global admin', 'global_admin'].includes(roleStr);
            const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
            const platformDisabled = new Set((Array.isArray(req.user?.platformDisabledPermissions) ? req.user.platformDisabledPermissions : []).map((p) => String(p).toLowerCase()));
            const canExport =
                Boolean(req.user?.isPlatformSuperAdmin) ||
                (!platformDisabled.has('export_data') && (isAdmin || (perms.includes('export_data') && !perms.includes('customer_disable_excel_export_report'))));
            if (!canExport) {
                return res.status(403).json({ error: 'You do not have permission to export reports.' });
            }
        }

        // Load branches for hierarchy & user scoping
        const allBranches = await prisma.branch.findMany({
            where: { ispId, isDeleted: false },
            select: { id: true, name: true, code: true, parentId: true, isReseller: true },
            orderBy: { name: 'asc' }
        });
        const branchById = new Map(allBranches.map(b => [b.id, b]));
        const childBranchIdsByOrg = new Map();
        for (const b of allBranches) {
            if (b.parentId) {
                if (!childBranchIdsByOrg.has(b.parentId)) childBranchIdsByOrg.set(b.parentId, new Set());
                childBranchIdsByOrg.get(b.parentId).add(b.id);
            }
        }

        // Resolve logged-in user's accessible branch IDs (null = global)
        let allowedBranchIds = null;
        if (req.branchId) {
            const seed = new Set([Number(req.selectedBranchId || req.branchId)]);
            if (Array.isArray(req.user?.userBranches)) {
                req.user.userBranches.forEach(ub => {
                    if (ub?.branchId) seed.add(Number(ub.branchId));
                });
            }
            let changed = true;
            while (changed) {
                changed = false;
                for (const b of allBranches) {
                    if (b.parentId && seed.has(b.parentId) && !seed.has(b.id)) {
                        seed.add(b.id);
                        changed = true;
                    }
                }
            }
            allowedBranchIds = seed;
        }

        // Date range filter (defaults to today if neither provided unless startDate==='ALL')
        const dateCol = dateField === 'createdAt' ? 'createdAt' : 'orderDate';
        const dateFilter = {};
        const parseDateBoundary = (val, isEnd) => {
            const s = String(val || '').trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
                return new Date(`${s}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:45`);
            }
            const d = new Date(s);
            if (isNaN(d.getTime())) return null;
            if (isEnd) d.setHours(23, 59, 59, 999);
            else d.setHours(0, 0, 0, 0);
            return d;
        };
        if (startDate && startDate !== 'ALL') {
            const d = parseDateBoundary(startDate, false);
            if (d) dateFilter.gte = d;
        }
        if (endDate && endDate !== 'ALL') {
            const d = parseDateBoundary(endDate, true);
            if (d) dateFilter.lte = d;
        }

        const catNorm = String(category || 'all').trim().toLowerCase();
        const isCancelledTab = catNorm === 'cancelled';

        const whereClause = {
            isDeleted: isCancelledTab,
            customer: { ispId },
            ...(Object.keys(dateFilter).length > 0 ? { [dateCol]: dateFilter } : {})
        };

        const [orders, allPlans, allPackages, paymentMethodRows] = await Promise.all([
            prisma.customerOrderManagement.findMany({
                where: whereClause,
                include: {
                    items: true,
                    packagePrice: {
                        include: {
                            packagePlanDetails: { select: { id: true, planName: true } }
                        }
                    },
                    customer: {
                        select: {
                            id: true,
                            customerUniqueId: true,
                            branchId: true,
                            subBranchId: true,
                            isFree: true,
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
                            connectionUsers: {
                                where: { isDeleted: false },
                                select: { username: true },
                                take: 1
                            }
                        }
                    }
                },
                orderBy: [{ [dateCol]: 'desc' }, { id: 'desc' }],
                ...(exportFormat === 'json' ? { take: 10000 } : {})
            }),
            prisma.packagePlan.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, planName: true },
                orderBy: { planName: 'asc' }
            }).catch(() => []),
            prisma.packagePrice.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, planId: true, packageName: true, packageDuration: true, price: true },
                orderBy: { packageName: 'asc' }
            }).catch(() => []),
            prisma.billingPaymentMethod.findMany({
                where: { ispId },
                select: { code: true, name: true },
                orderBy: { name: 'asc' }
            }).catch(() => [])
        ]);

        // Determine earliest non-deleted order ID per customer to accurately classify New vs Renew
        const customerIds = Array.from(new Set(orders.map(o => o.customerId).filter(Boolean)));
        const firstOrderByCustomer = new Map();
        if (customerIds.length > 0) {
            const groupedFirst = await prisma.customerOrderManagement.groupBy({
                by: ['customerId'],
                where: { customerId: { in: customerIds }, isDeleted: false },
                _min: { id: true }
            });
            for (const row of groupedFirst) {
                firstOrderByCustomer.set(row.customerId, row._min.id);
            }
        }

        const orgFilterId = organizationId && organizationId !== 'ALL' ? Number(organizationId) : null;
        const subBranchFilterId = branchId && branchId !== 'ALL' ? Number(branchId) : null;
        const planFilterId = planId && planId !== 'ALL' ? Number(planId) : null;
        const pkgFilterId = packageId && packageId !== 'ALL' ? Number(packageId) : null;
        const typeFilter = String(orderType || 'ALL').trim().toUpperCase();
        const payStatusFilter = String(paymentStatus || 'ALL').trim().toUpperCase();
        const payModeFilter = String(paymentMode || 'ALL').trim().toUpperCase();
        const accSyncFilter = String(accountSync || 'ALL').trim().toUpperCase();
        const scopeFilter = String(companyScope || 'all').trim().toLowerCase();
        const searchTerm = String(search || '').trim().toLowerCase();

        const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

        const enriched = orders.map(o => {
            const cust = o.customer;
            const rawBranchId = cust?.branchId ? Number(cust.branchId) : null;
            const rawSubId = cust?.subBranchId ? Number(cust.subBranchId) : null;

            const primaryBranch = rawBranchId ? branchById.get(rawBranchId) : null;
            const subBranch = rawSubId ? branchById.get(rawSubId) : null;

            let orgObj = null;
            let subObj = null;
            if (subBranch) {
                subObj = subBranch;
                orgObj = subBranch.parentId ? branchById.get(subBranch.parentId) : primaryBranch;
            } else if (primaryBranch) {
                if (primaryBranch.parentId) {
                    subObj = primaryBranch;
                    orgObj = branchById.get(primaryBranch.parentId) || null;
                } else {
                    orgObj = primaryBranch;
                }
            }

            const effectiveBranchId = subObj?.id || orgObj?.id || null;
            const orgBranchLabel = orgObj && subObj
                ? `${orgObj.name} / ${subObj.name}`
                : orgObj
                    ? orgObj.name
                    : subObj
                        ? subObj.name
                        : 'Company Direct';

            const lead = cust?.lead;
            const customerName = lead
                ? [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' ').trim()
                : (cust?.customerUniqueId || `Customer #${o.customerId}`);
            const username = cust?.connectionUsers?.[0]?.username || cust?.customerUniqueId || '';
            const phone = lead?.phoneNumber || '';
            const address = [lead?.address, lead?.street, lead?.district].filter(Boolean).join(', ') || '';

            const items = Array.isArray(o.items) ? o.items : [];
            const discountAmount = round2(
                items
                    .filter(it => Number(it.itemPrice) < 0 || String(it.referenceId || '').toUpperCase() === 'DISCOUNT')
                    .reduce((sum, it) => sum + Math.abs(Number(it.itemPrice || 0)), 0)
            );
            const totalAmount = round2(o.totalAmount || 0);
            const isPaid = Boolean(o.isPaid);
            const isCancelledOrder = !o.isActive || String(o.paymentId || '').toUpperCase() === 'CANCELLED';
            const isCreditOrder = !isCancelledOrder && !isPaid && String(o.paymentId || '').toUpperCase().includes('CREDIT');
            const cashAmount = isPaid ? totalAmount : 0;
            const creditAmount = isCreditOrder ? totalAmount : 0;
            const remainingAmount = isPaid || isCancelledOrder ? 0 : totalAmount;

            const isReseller = Boolean(orgObj?.isReseller || subObj?.isReseller || primaryBranch?.isReseller || (orgObj?.parentId && branchById.get(orgObj.parentId)?.isReseller));
            const isNew = firstOrderByCustomer.get(o.customerId) === o.id;
            const rechargeType = isNew ? 'NEW' : 'RENEW';
            const paymentMethodMap = new Map(paymentMethodRows.map(m => [String(m.code || '').toUpperCase(), m.name]));
            const matchedMethodName = paymentMethodMap.get(String(o.paymentId || '').toUpperCase()) || null;
            const resolvedPayMode = isCancelledOrder
                ? 'CANCELLED'
                : isPaid
                    ? formatPaymentModeLabel({ value: o.paymentId, methodName: matchedMethodName, isReseller })
                    : isCreditOrder
                        ? formatPaymentModeLabel({ value: 'CREDIT', isCredit: true, isReseller })
                        : 'UNPAID';
            const isNonBillable = Boolean(cust?.isFree) || totalAmount === 0 || String(o.paymentId || '').toUpperCase() === 'DISCOUNT_100' || String(o.paymentId || '').toUpperCase() === 'FREE';
            const planName = o.packagePrice?.packagePlanDetails?.planName || (o.package ? `Plan #${o.packagePrice?.planId || ''}` : 'Custom / Non-Package');
            const packageName = o.packagePrice?.packageName || (items[0]?.itemName || 'Custom Invoice');
            const duration = o.packagePrice?.packageDuration || '';
            const accountSynced = Boolean(o.accountingInvoiceId);
            const dateVal = o[dateCol] || o.orderDate || o.createdAt;
            const dateKey = dateVal ? new Date(dateVal).toISOString().slice(0, 10) : '';

            return {
                id: o.id,
                orderDate: o.orderDate,
                createdAt: o.createdAt,
                dateKey,
                customerId: o.customerId,
                customerUniqueId: cust?.customerUniqueId || `CUST-${o.customerId}`,
                customerName,
                username,
                phone,
                address,
                organizationId: orgObj?.id || null,
                organizationName: orgObj?.name || (subObj ? 'Organization' : 'Company Direct'),
                subBranchId: subObj?.id || null,
                subBranchName: subObj?.name || null,
                effectiveBranchId,
                orgBranchLabel,
                isReseller,
                isCompanyDirect: !orgObj && !subObj,
                invoiceId: o.invoiceId || '',
                invoiceNumber: o.invoiceId || `INV-${String(o.id).padStart(4, '0')}`,
                receiptNo: o.invoiceId || `#${o.id}`,
                planId: o.packagePrice?.planId || null,
                planName,
                packageId: o.package || null,
                packageName,
                duration,
                packageLabel: duration ? `${planName} - ${packageName} (${duration})` : `${planName}${packageName && packageName !== planName ? ` - ${packageName}` : ''}`,
                totalAmount,
                cashAmount,
                creditAmount,
                remainingAmount,
                discountAmount,
                paymentMode: resolvedPayMode,
                isPaid,
                isCredit: isCreditOrder,
                isCancelled: isCancelledOrder,
                paymentStatus: isCancelledOrder ? 'CANCELLED' : (isPaid ? 'PAID' : (isCreditOrder ? 'CREDIT' : 'PENDING')),
                rechargeType,
                isNonBillable,
                accountSynced,
                accountingInvoiceId: o.accountingInvoiceId || null,
                packageStart: o.packageStart,
                packageEnd: o.packageEnd,
                remarks: items.filter(i => Number(i.itemPrice) < 0).map(i => i.itemName).join('; ') || '',
                items: items.map(i => ({
                    id: i.id,
                    itemName: i.itemName,
                    referenceId: i.referenceId || null,
                    itemPrice: round2(i.itemPrice)
                }))
            };
        });

        // Apply all filters
        const filtered = enriched.filter(row => {
            // Branch-scope enforcement for non-global users
            if (allowedBranchIds) {
                const matchScope =
                    (row.subBranchId && allowedBranchIds.has(row.subBranchId)) ||
                    (row.organizationId && allowedBranchIds.has(row.organizationId));
                if (!matchScope) return false;
            }

            // Category tab filter
            if (catNorm === 'internet') {
                if (row.isNonBillable || !row.packageId) return false;
            } else if (catNorm === 'non_billable') {
                if (!row.isNonBillable) return false;
            }

            // Company vs Org/Branch scope filter
            if (scopeFilter === 'company_direct' && !row.isCompanyDirect) return false;
            if (scopeFilter === 'org_branch' && row.isCompanyDirect) return false;

            // Organization filter (includes its sub-branches)
            if (orgFilterId && !isNaN(orgFilterId)) {
                const orgAndSubs = new Set([orgFilterId, ...(childBranchIdsByOrg.get(orgFilterId) || [])]);
                const matchesOrg =
                    (row.organizationId && orgAndSubs.has(row.organizationId)) ||
                    (row.subBranchId && orgAndSubs.has(row.subBranchId));
                if (!matchesOrg) return false;
            }

            // Specific sub-branch / branch filter
            if (subBranchFilterId && !isNaN(subBranchFilterId)) {
                if (row.subBranchId !== subBranchFilterId && row.effectiveBranchId !== subBranchFilterId) {
                    return false;
                }
            }

            // Plan & Package filters
            if (planFilterId && !isNaN(planFilterId) && Number(row.planId) !== planFilterId) return false;
            if (pkgFilterId && !isNaN(pkgFilterId) && Number(row.packageId) !== pkgFilterId) return false;

            // New vs Renew
            if (typeFilter !== 'ALL' && row.rechargeType !== typeFilter) return false;

            // Paid vs Credit
            if (payStatusFilter === 'PAID' && !row.isPaid) return false;
            if (payStatusFilter === 'CREDIT' && row.isPaid) return false;

            // Payment mode
            if (payModeFilter !== 'ALL' && !String(row.paymentMode || '').toUpperCase().includes(payModeFilter)) return false;

            // Account sync status
            if (accSyncFilter === 'SENT' && !row.accountSynced) return false;
            if (accSyncFilter === 'NOT_SENT' && row.accountSynced) return false;

            // Search text
            if (searchTerm) {
                const hay = `${row.id} ${row.invoiceId} ${row.customerName} ${row.username} ${row.phone} ${row.customerUniqueId} ${row.orgBranchLabel} ${row.planName} ${row.packageName} ${row.paymentMode}`.toLowerCase();
                if (!hay.includes(searchTerm)) return false;
            }

            return true;
        });

        // If CSV / Excel / PDF export requested
        if (exportFormat !== 'json') {
            const includeItems = String(withItems).toLowerCase() === 'true';
            const exportData = filtered.map(r => ({
                date: r.orderDate ? new Date(r.orderDate).toLocaleString() : '',
                customerName: r.customerName,
                username: r.username,
                phone: r.phone,
                address: r.address || '',
                orgBranch: r.orgBranchLabel,
                invoiceNo: r.receiptNo,
                planName: r.planName,
                packageName: r.duration ? `${r.packageName} (${r.duration})` : r.packageName,
                invoiceAmt: r.totalAmount.toFixed(2),
                discount: r.discountAmount.toFixed(2),
                paymentMode: r.paymentMode,
                paymentStatus: r.paymentStatus,
                type: r.rechargeType,
                newExpiry: r.packageEnd ? new Date(r.packageEnd).toLocaleDateString() : '',
                accountSync: r.accountSynced ? 'Sent' : 'Not Sent',
                ...(includeItems
                    ? { items: r.items.map(it => `${it.itemName}: NPR ${it.itemPrice}`).join(' | ') }
                    : {}),
                remarks: r.remarks
            }));

            const headers = {
                date: 'Created Date',
                customerName: 'Customer',
                username: 'Username',
                phone: 'Primary Mobile',
                address: 'Address',
                orgBranch: 'Organization / Branch',
                invoiceNo: 'Invoice / Receipt #',
                planName: 'Plan',
                packageName: 'Package',
                invoiceAmt: 'Invoice Amt (NPR)',
                discount: 'Discount (NPR)',
                paymentMode: 'Payment Mode',
                paymentStatus: 'Payment Status',
                type: 'Type (New/Renew)',
                newExpiry: 'New Expiry Date',
                accountSync: 'Account Sync',
                ...(includeItems ? { items: 'Itemized Details' } : {}),
                remarks: 'Remarks'
            };

            const title = `Collection & Recharge Report${startDate || endDate ? ` (${startDate || 'Start'} to ${endDate || 'Today'})` : ''}`;
            return exportRows(req, res, title, 'collection_recharge_report', exportData, headers);
        }

        // Compute KPI summary
        const summary = {
            totalCount: filtered.length,
            newCount: 0,
            renewCount: 0,
            totalSales: 0,
            cashAmount: 0,
            creditAmount: 0,
            remainingAmount: 0,
            totalDiscount: 0
        };

        const byOrgBranchMap = new Map();
        const byPlanPkgMap = new Map();
        const byPayModeMap = new Map();
        const byDateMap = new Map();

        for (const r of filtered) {
            if (r.rechargeType === 'NEW') summary.newCount += 1;
            else summary.renewCount += 1;
            summary.totalSales = round2(summary.totalSales + r.totalAmount);
            summary.cashAmount = round2(summary.cashAmount + r.cashAmount);
            summary.creditAmount = round2(summary.creditAmount + r.creditAmount);
            summary.remainingAmount = round2(summary.remainingAmount + r.remainingAmount);
            summary.totalDiscount = round2(summary.totalDiscount + r.discountAmount);

            // Breakdown 1: Organization / Branch
            const obKey = `${r.organizationId || 0}:${r.subBranchId || 0}`;
            if (!byOrgBranchMap.has(obKey)) {
                byOrgBranchMap.set(obKey, {
                    organizationName: r.organizationName,
                    subBranchName: r.subBranchName || '—',
                    label: r.orgBranchLabel,
                    count: 0,
                    newCount: 0,
                    renewCount: 0,
                    sales: 0,
                    cash: 0,
                    credit: 0,
                    discount: 0
                });
            }
            const ob = byOrgBranchMap.get(obKey);
            ob.count += 1;
            if (r.rechargeType === 'NEW') ob.newCount += 1;
            else ob.renewCount += 1;
            ob.sales = round2(ob.sales + r.totalAmount);
            ob.cash = round2(ob.cash + r.cashAmount);
            ob.credit = round2(ob.credit + r.creditAmount);
            ob.discount = round2(ob.discount + r.discountAmount);

            // Breakdown 2: Plan / Package
            const ppKey = `${r.planId || 0}:${r.packageId || 0}:${r.packageName}`;
            if (!byPlanPkgMap.has(ppKey)) {
                byPlanPkgMap.set(ppKey, {
                    planName: r.planName,
                    packageName: r.packageName,
                    duration: r.duration || '—',
                    count: 0,
                    newCount: 0,
                    renewCount: 0,
                    sales: 0,
                    cash: 0,
                    credit: 0,
                    discount: 0
                });
            }
            const pp = byPlanPkgMap.get(ppKey);
            pp.count += 1;
            if (r.rechargeType === 'NEW') pp.newCount += 1;
            else pp.renewCount += 1;
            pp.sales = round2(pp.sales + r.totalAmount);
            pp.cash = round2(pp.cash + r.cashAmount);
            pp.credit = round2(pp.credit + r.creditAmount);
            pp.discount = round2(pp.discount + r.discountAmount);

            // Breakdown 3: Payment Mode
            const pmKey = r.paymentMode || 'CASH';
            if (!byPayModeMap.has(pmKey)) {
                byPayModeMap.set(pmKey, { paymentMode: pmKey, count: 0, amount: 0, discount: 0 });
            }
            const pm = byPayModeMap.get(pmKey);
            pm.count += 1;
            pm.amount = round2(pm.amount + r.totalAmount);
            pm.discount = round2(pm.discount + r.discountAmount);

            // Breakdown 4: Daily Date-Wise
            const dk = r.dateKey || 'Unknown';
            if (!byDateMap.has(dk)) {
                byDateMap.set(dk, {
                    date: dk,
                    count: 0,
                    newCount: 0,
                    renewCount: 0,
                    sales: 0,
                    cash: 0,
                    credit: 0,
                    discount: 0
                });
            }
            const db = byDateMap.get(dk);
            db.count += 1;
            if (r.rechargeType === 'NEW') db.newCount += 1;
            else db.renewCount += 1;
            db.sales = round2(db.sales + r.totalAmount);
            db.cash = round2(db.cash + r.cashAmount);
            db.credit = round2(db.credit + r.creditAmount);
            db.discount = round2(db.discount + r.discountAmount);
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.min(200, Math.max(10, parseInt(limit, 10) || 25));
        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const safePage = Math.min(pageNum, totalPages);
        const paginatedRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

        // Build scoped filter options for UI
        const visibleBranches = allowedBranchIds
            ? allBranches.filter(b => allowedBranchIds.has(b.id))
            : allBranches;
        const organizations = visibleBranches.filter(b => !b.parentId);
        const subBranches = visibleBranches.filter(b => Boolean(b.parentId));

        const modeSet = new Set(['CASH', 'CREDIT', 'ESEWA', 'KHALTI', 'FONEPAY', 'CONNECTIPS', 'PRABHUPAY', 'IMEPAY', 'BANK_TRANSFER', 'DISCOUNT_100', 'EXTERNAL']);
        paymentMethodRows.forEach(m => { if (m.code) modeSet.add(String(m.code).toUpperCase()); });
        enriched.forEach(r => { if (r.paymentMode) modeSet.add(r.paymentMode); });

        return res.json({
            success: true,
            data: {
                isGlobal: !req.branchId,
                allowedColumns: getPermittedReportColumns(req, 'collections'),
                summary,
                rows: paginatedRows,
                pagination: {
                    page: safePage,
                    limit: pageSize,
                    total,
                    totalPages
                },
                breakdowns: {
                    byOrganizationBranch: Array.from(byOrgBranchMap.values()).sort((a, b) => b.sales - a.sales),
                    byPlanPackage: Array.from(byPlanPkgMap.values()).sort((a, b) => b.sales - a.sales),
                    byPaymentMode: Array.from(byPayModeMap.values()).sort((a, b) => b.amount - a.amount),
                    byDate: Array.from(byDateMap.values()).sort((a, b) => b.date.localeCompare(a.date))
                },
                filterOptions: {
                    organizations,
                    subBranches,
                    plans: allPlans,
                    packages: allPackages,
                    paymentModes: Array.from(modeSet).sort()
                }
            }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Billing Invoices Report
 * Generate full billing invoice details list with Invoice Number, Order ID, Organization, Branch,
 * Reseller tag, Date, Plan/Package, Amount, Discount, Status (Paid/Credit/Pending/Overdue/Cancelled),
 * Payment Mode, and Accounting Reference.
 */
async function getInvoicesReport(req, res, next) {
    try {
        const prisma = req.prisma;
        const ispId = Number(req.ispId);
        const {
            format = 'json',
            startDate,
            endDate,
            dateField = 'orderDate', // orderDate | createdAt | packageEnd
            organizationId = 'ALL',
            branchId = 'ALL',
            status = 'ALL', // ALL | PAID | CREDIT | PENDING | OVERDUE | CANCELLED
            paymentMode = 'ALL',
            planId = 'ALL',
            packageId = 'ALL',
            resellerFilter = 'ALL', // ALL | RESELLER | STANDARD
            accountSync = 'ALL', // ALL | SENT | NOT_SENT
            search = '',
            withItems = 'false',
            page = '1',
            limit = '25'
        } = req.query || {};

        const exportFormat = String(format || 'json').trim().toLowerCase();
        if (exportFormat !== 'json') {
            const roleStr = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
            const isAdmin = Boolean(req.user?.isPlatformSuperAdmin) || ['administrator', 'admin', 'isp_admin', 'super_admin', 'super admin', 'global admin', 'global_admin'].includes(roleStr);
            const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
            const platformDisabled = new Set((Array.isArray(req.user?.platformDisabledPermissions) ? req.user.platformDisabledPermissions : []).map((p) => String(p).toLowerCase()));
            const canExport =
                Boolean(req.user?.isPlatformSuperAdmin) ||
                (!platformDisabled.has('export_data') && (isAdmin || (perms.includes('export_data') && !perms.includes('customer_disable_excel_export_report'))));
            if (!canExport) {
                return res.status(403).json({ error: 'You do not have permission to export reports.' });
            }
        }

        const allBranches = await prisma.branch.findMany({
            where: { ispId, isDeleted: false },
            select: { id: true, name: true, code: true, parentId: true, isReseller: true },
            orderBy: { name: 'asc' }
        });
        const branchById = new Map(allBranches.map(b => [b.id, b]));
        const childBranchIdsByOrg = new Map();
        for (const b of allBranches) {
            if (b.parentId) {
                if (!childBranchIdsByOrg.has(b.parentId)) childBranchIdsByOrg.set(b.parentId, new Set());
                childBranchIdsByOrg.get(b.parentId).add(b.id);
            }
        }

        let allowedBranchIds = null;
        if (req.branchId) {
            const seed = new Set([Number(req.selectedBranchId || req.branchId)]);
            if (Array.isArray(req.user?.userBranches)) {
                req.user.userBranches.forEach(ub => {
                    if (ub?.branchId) seed.add(Number(ub.branchId));
                });
            }
            let changed = true;
            while (changed) {
                changed = false;
                for (const b of allBranches) {
                    if (b.parentId && seed.has(b.parentId) && !seed.has(b.id)) {
                        seed.add(b.id);
                        changed = true;
                    }
                }
            }
            allowedBranchIds = seed;
        }

        const validDateFields = new Set(['orderDate', 'createdAt', 'packageEnd']);
        const dateCol = validDateFields.has(dateField) ? dateField : 'orderDate';
        const dateFilter = {};
        const parseInvBoundary = (val, isEnd) => {
            const s = String(val || '').trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
                return new Date(`${s}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:45`);
            }
            const d = new Date(s);
            if (isNaN(d.getTime())) return null;
            if (isEnd) d.setHours(23, 59, 59, 999);
            else d.setHours(0, 0, 0, 0);
            return d;
        };
        if (startDate && startDate !== 'ALL') {
            const d = parseInvBoundary(startDate, false);
            if (d) dateFilter.gte = d;
        }
        if (endDate && endDate !== 'ALL') {
            const d = parseInvBoundary(endDate, true);
            if (d) dateFilter.lte = d;
        }

        const [orders, allPlans, allPackages, paymentMethodRows] = await Promise.all([
            prisma.customerOrderManagement.findMany({
                where: {
                    isDeleted: false,
                    customer: { ispId },
                    ...(Object.keys(dateFilter).length > 0 ? { [dateCol]: dateFilter } : {})
                },
                include: {
                    items: true,
                    packagePrice: {
                        include: {
                            packagePlanDetails: { select: { id: true, planName: true } }
                        }
                    },
                    customer: {
                        select: {
                            id: true,
                            customerUniqueId: true,
                            branchId: true,
                            subBranchId: true,
                            isFree: true,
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
                            connectionUsers: {
                                where: { isDeleted: false },
                                select: { username: true },
                                take: 1
                            }
                        }
                    }
                },
                orderBy: [{ [dateCol]: 'desc' }, { id: 'desc' }],
                ...(exportFormat === 'json' ? { take: 15000 } : {})
            }),
            prisma.packagePlan.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, planName: true },
                orderBy: { planName: 'asc' }
            }).catch(() => []),
            prisma.packagePrice.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, planId: true, packageName: true, packageDuration: true, price: true },
                orderBy: { packageName: 'asc' }
            }).catch(() => []),
            prisma.billingPaymentMethod.findMany({
                where: { ispId },
                select: { id: true, code: true, name: true },
                orderBy: { name: 'asc' }
            }).catch(() => [])
        ]);

        const paymentMethodById = new Map(paymentMethodRows.map(m => [m.id, m]));
        const paymentMethodByCode = new Map(paymentMethodRows.map(m => [String(m.code || '').toUpperCase(), m]));
        const now = new Date();
        const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

        const enriched = orders.map(o => {
            const cust = o.customer;
            const rawBranchId = cust?.branchId ? Number(cust.branchId) : null;
            const rawSubId = cust?.subBranchId ? Number(cust.subBranchId) : null;

            const primaryBranch = rawBranchId ? branchById.get(rawBranchId) : null;
            const subBranch = rawSubId ? branchById.get(rawSubId) : null;

            let orgObj = null;
            let branchObj = null;
            if (subBranch) {
                branchObj = subBranch;
                orgObj = subBranch.parentId ? branchById.get(subBranch.parentId) : primaryBranch;
            } else if (primaryBranch) {
                if (primaryBranch.parentId) {
                    branchObj = primaryBranch;
                    orgObj = branchById.get(primaryBranch.parentId) || null;
                } else {
                    orgObj = primaryBranch;
                }
            }

            const isReseller = Boolean(
                orgObj?.isReseller ||
                branchObj?.isReseller ||
                primaryBranch?.isReseller ||
                (orgObj?.parentId && branchById.get(orgObj.parentId)?.isReseller)
            );

            const orgBranchLabel = orgObj && branchObj
                ? `${orgObj.name} / ${branchObj.name}`
                : orgObj
                    ? orgObj.name
                    : branchObj
                        ? branchObj.name
                        : 'Company Direct';

            const lead = cust?.lead;
            const customerName = lead
                ? [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' ').trim()
                : (cust?.customerUniqueId || `Customer #${o.customerId}`);
            const username = cust?.connectionUsers?.[0]?.username || cust?.customerUniqueId || '';
            const phone = lead?.phoneNumber || '';
            const address = [lead?.address, lead?.street, lead?.district].filter(Boolean).join(', ') || '';

            const items = Array.isArray(o.items) ? o.items : [];
            const discountAmount = round2(
                items
                    .filter(it => Number(it.itemPrice) < 0 || String(it.referenceId || '').toUpperCase() === 'DISCOUNT')
                    .reduce((sum, it) => sum + Math.abs(Number(it.itemPrice || 0)), 0)
            );
            const totalAmount = round2(o.totalAmount || 0);
            const isCancelled = !o.isActive || String(o.paymentId || '').toUpperCase() === 'CANCELLED';
            const isPaid = !isCancelled && Boolean(o.isPaid);
            const isCredit = !isCancelled && !isPaid && String(o.paymentId || '').toUpperCase().includes('CREDIT');
            const isOverdue = !isCancelled && !isPaid && !isCredit && Boolean(o.packageEnd && new Date(o.packageEnd) < now);
            const invoiceStatus = isCancelled ? 'CANCELLED' : (isPaid ? 'PAID' : (isCredit ? 'CREDIT' : (isOverdue ? 'OVERDUE' : 'PENDING')));

            const pmRecord = (o.paymentMethodId ? paymentMethodById.get(o.paymentMethodId) : null)
                || paymentMethodByCode.get(String(o.paymentId || '').toUpperCase())
                || null;

            const resolvedPaymentMode = isCancelled
                ? 'Cancelled'
                : isPaid
                    ? formatPaymentModeLabel({ value: o.paymentId, methodName: pmRecord?.name, isReseller })
                    : isCredit
                        ? formatPaymentModeLabel({ value: 'CREDIT', isCredit: true, isReseller })
                        : 'Unpaid';

            const planName = o.packagePrice?.packagePlanDetails?.planName || (o.package ? `Plan #${o.packagePrice?.planId || ''}` : 'Custom Invoice');
            const packageName = o.packagePrice?.packageName || (items[0]?.itemName || 'Custom Invoice');
            const duration = o.packagePrice?.packageDuration || '';
            const dateVal = o[dateCol] || o.orderDate || o.createdAt;
            const dateKey = dateVal ? new Date(dateVal).toISOString().slice(0, 10) : '';
            const billingInvoiceNo = o.invoiceId || `INV-${String(o.id).padStart(4, '0')}`;

            return {
                id: o.id,
                orderId: `#${o.id}`,
                invoiceNumber: billingInvoiceNo,
                rawInvoiceId: o.invoiceId || null,
                hasOfficialInvoiceNo: Boolean(o.invoiceId),
                orderDate: o.orderDate,
                createdAt: o.createdAt,
                dueDate: o.packageEnd,
                dateKey,
                customerId: o.customerId,
                customerUniqueId: cust?.customerUniqueId || `CUST-${o.customerId}`,
                customerName,
                username,
                phone,
                address,
                organizationId: orgObj?.id || null,
                organizationName: orgObj?.name || 'Company Direct',
                branchId: branchObj?.id || null,
                branchName: branchObj?.name || '—',
                effectiveBranchId: branchObj?.id || orgObj?.id || null,
                orgBranchLabel,
                isReseller,
                planId: o.packagePrice?.planId || null,
                planName,
                packageId: o.package || null,
                packageName,
                duration,
                packageLabel: duration ? `${planName} - ${packageName} (${duration})` : `${planName}${packageName && packageName !== planName ? ` - ${packageName}` : ''}`,
                totalAmount,
                discountAmount,
                status: invoiceStatus,
                paymentMode: resolvedPaymentMode,
                isPaid,
                isCredit,
                isCancelled,
                accountSynced: Boolean(o.accountingInvoiceId),
                accountingProvider: o.accountingProvider || null,
                accountingInvoiceId: o.accountingInvoiceId || null,
                accountingInvoiceUrl: o.accountingInvoiceUrl || null,
                remarks: items.filter(i => Number(i.itemPrice) < 0).map(i => i.itemName).join('; ') || '',
                items: items.map(i => ({
                    id: i.id,
                    itemName: i.itemName,
                    referenceId: i.referenceId || null,
                    itemPrice: round2(i.itemPrice)
                }))
            };
        });

        const orgFilterId = organizationId && organizationId !== 'ALL' ? Number(organizationId) : null;
        const branchFilterId = branchId && branchId !== 'ALL' ? Number(branchId) : null;
        const planFilterId = planId && planId !== 'ALL' ? Number(planId) : null;
        const pkgFilterId = packageId && packageId !== 'ALL' ? Number(packageId) : null;
        const statusFilter = String(status || 'ALL').trim().toUpperCase();
        const payModeFilter = String(paymentMode || 'ALL').trim().toUpperCase();
        const resellerMode = String(resellerFilter || 'ALL').trim().toUpperCase();
        const accSyncFilter = String(accountSync || 'ALL').trim().toUpperCase();
        const searchTerm = String(search || '').trim().toLowerCase();

        const filtered = enriched.filter(row => {
            if (allowedBranchIds) {
                const matchScope =
                    (row.branchId && allowedBranchIds.has(row.branchId)) ||
                    (row.organizationId && allowedBranchIds.has(row.organizationId));
                if (!matchScope) return false;
            }
            if (orgFilterId && !isNaN(orgFilterId)) {
                const orgAndSubs = new Set([orgFilterId, ...(childBranchIdsByOrg.get(orgFilterId) || [])]);
                const matchesOrg =
                    (row.organizationId && orgAndSubs.has(row.organizationId)) ||
                    (row.branchId && orgAndSubs.has(row.branchId));
                if (!matchesOrg) return false;
            }
            if (branchFilterId && !isNaN(branchFilterId)) {
                if (row.branchId !== branchFilterId && row.effectiveBranchId !== branchFilterId) {
                    return false;
                }
            }
            if (statusFilter !== 'ALL' && row.status !== statusFilter) return false;
            if (payModeFilter !== 'ALL' && !String(row.paymentMode || '').toUpperCase().includes(payModeFilter)) return false;
            if (planFilterId && !isNaN(planFilterId) && Number(row.planId) !== planFilterId) return false;
            if (pkgFilterId && !isNaN(pkgFilterId) && Number(row.packageId) !== pkgFilterId) return false;
            if (resellerMode === 'RESELLER' && !row.isReseller) return false;
            if (resellerMode === 'STANDARD' && row.isReseller) return false;
            if (accSyncFilter === 'SENT' && !row.accountSynced) return false;
            if (accSyncFilter === 'NOT_SENT' && row.accountSynced) return false;
            if (searchTerm) {
                const hay = `${row.id} ${row.invoiceNumber} ${row.rawInvoiceId || ''} ${row.customerName} ${row.username} ${row.phone} ${row.customerUniqueId} ${row.orgBranchLabel} ${row.planName} ${row.packageName} ${row.paymentMode} ${row.accountingInvoiceId || ''}`.toLowerCase();
                if (!hay.includes(searchTerm)) return false;
            }
            return true;
        });

        if (exportFormat !== 'json') {
            const includeItems = String(withItems).toLowerCase() === 'true';
            const totalBilled = filtered.reduce((s, r) => s + r.totalAmount, 0);
            const totalDisc = filtered.reduce((s, r) => s + r.discountAmount, 0);

            const exportData = filtered.map(r => ({
                invoiceNumber: r.invoiceNumber,
                orderId: r.orderId,
                billingDate: r.orderDate ? new Date(r.orderDate).toLocaleDateString() : '',
                dueDate: r.dueDate ? new Date(r.dueDate).toLocaleDateString() : '',
                organization: r.organizationName,
                branch: r.branchName,
                reseller: r.isReseller ? 'Yes' : 'No',
                customerName: r.customerName,
                customerCode: r.customerUniqueId,
                username: r.username,
                phone: r.phone,
                address: r.address || '',
                packageName: r.packageLabel,
                discount: r.discountAmount.toFixed(2),
                amount: r.totalAmount.toFixed(2),
                status: r.status,
                paymentMode: r.paymentMode,
                accountingRef: r.accountingInvoiceId ? `${r.accountingProvider || 'ACC'} #${r.accountingInvoiceId}` : 'Not Synced',
                ...(includeItems ? { items: r.items.map(it => `${it.itemName}: NPR ${it.itemPrice}`).join(' | ') } : {}),
                remarks: r.remarks
            }));

            exportData.push({
                invoiceNumber: `TOTAL (${filtered.length} Invoices)`,
                orderId: '',
                billingDate: '',
                dueDate: '',
                organization: '',
                branch: '',
                reseller: '',
                customerName: '',
                customerCode: '',
                username: '',
                phone: '',
                address: '',
                packageName: '',
                discount: round2(totalDisc).toFixed(2),
                amount: round2(totalBilled).toFixed(2),
                status: '',
                paymentMode: '',
                accountingRef: '',
                ...(includeItems ? { items: '' } : {}),
                remarks: ''
            });

            const headers = {
                invoiceNumber: 'Billing Invoice No',
                orderId: 'Order ID',
                billingDate: 'Billing Date',
                dueDate: 'Due Date',
                organization: 'Organization',
                branch: 'Branch',
                reseller: 'Reseller',
                customerName: 'Customer Name',
                customerCode: 'Customer ID',
                username: 'Username',
                phone: 'Phone',
                address: 'Address',
                packageName: 'Plan / Package',
                discount: 'Discount (NPR)',
                amount: 'Amount (NPR)',
                status: 'Status',
                paymentMode: 'Payment Mode',
                accountingRef: 'Accounting Invoice',
                ...(includeItems ? { items: 'Line Items' } : {}),
                remarks: 'Remarks'
            };

            const title = `Billing Invoices Report${startDate && startDate !== 'ALL' ? ` (${startDate} to ${endDate && endDate !== 'ALL' ? endDate : 'Today'})` : ''}`;
            return exportRows(req, res, title, 'billing_invoices_report', exportData, headers);
        }

        const summary = {
            totalCount: filtered.length,
            totalAmount: 0,
            paidCount: 0,
            paidAmount: 0,
            creditCount: 0,
            creditAmount: 0,
            pendingCount: 0,
            pendingAmount: 0,
            overdueCount: 0,
            overdueAmount: 0,
            cancelledCount: 0,
            cancelledAmount: 0,
            totalDiscount: 0
        };

        const byOrgBranchMap = new Map();
        const byPayModeMap = new Map();
        const byDateMap = new Map();

        for (const r of filtered) {
            summary.totalAmount = round2(summary.totalAmount + r.totalAmount);
            summary.totalDiscount = round2(summary.totalDiscount + r.discountAmount);
            if (r.status === 'PAID') {
                summary.paidCount += 1;
                summary.paidAmount = round2(summary.paidAmount + r.totalAmount);
            } else if (r.status === 'CREDIT') {
                summary.creditCount += 1;
                summary.creditAmount = round2(summary.creditAmount + r.totalAmount);
            } else if (r.status === 'OVERDUE') {
                summary.overdueCount += 1;
                summary.overdueAmount = round2(summary.overdueAmount + r.totalAmount);
            } else if (r.status === 'CANCELLED') {
                summary.cancelledCount += 1;
                summary.cancelledAmount = round2(summary.cancelledAmount + r.totalAmount);
            } else {
                summary.pendingCount += 1;
                summary.pendingAmount = round2(summary.pendingAmount + r.totalAmount);
            }

            const obKey = `${r.organizationId || 0}:${r.branchId || 0}`;
            if (!byOrgBranchMap.has(obKey)) {
                byOrgBranchMap.set(obKey, {
                    organizationName: r.organizationName,
                    branchName: r.branchName,
                    label: r.orgBranchLabel,
                    isReseller: r.isReseller,
                    count: 0,
                    totalAmount: 0,
                    paidAmount: 0,
                    creditAmount: 0,
                    pendingAmount: 0,
                    discount: 0
                });
            }
            const ob = byOrgBranchMap.get(obKey);
            ob.count += 1;
            ob.totalAmount = round2(ob.totalAmount + r.totalAmount);
            ob.discount = round2(ob.discount + r.discountAmount);
            if (r.status === 'PAID') ob.paidAmount = round2(ob.paidAmount + r.totalAmount);
            else if (r.status === 'CREDIT') ob.creditAmount = round2(ob.creditAmount + r.totalAmount);
            else if (r.status !== 'CANCELLED') ob.pendingAmount = round2(ob.pendingAmount + r.totalAmount);

            const pmKey = r.paymentMode || 'Unpaid';
            if (!byPayModeMap.has(pmKey)) {
                byPayModeMap.set(pmKey, { paymentMode: pmKey, count: 0, amount: 0, discount: 0 });
            }
            const pm = byPayModeMap.get(pmKey);
            pm.count += 1;
            pm.amount = round2(pm.amount + r.totalAmount);
            pm.discount = round2(pm.discount + r.discountAmount);

            const dk = r.dateKey || 'Unknown';
            if (!byDateMap.has(dk)) {
                byDateMap.set(dk, { date: dk, count: 0, totalAmount: 0, paidAmount: 0, creditAmount: 0, pendingAmount: 0, discount: 0 });
            }
            const db = byDateMap.get(dk);
            db.count += 1;
            db.totalAmount = round2(db.totalAmount + r.totalAmount);
            db.discount = round2(db.discount + r.discountAmount);
            if (r.status === 'PAID') db.paidAmount = round2(db.paidAmount + r.totalAmount);
            else if (r.status === 'CREDIT') db.creditAmount = round2(db.creditAmount + r.totalAmount);
            else if (r.status !== 'CANCELLED') db.pendingAmount = round2(db.pendingAmount + r.totalAmount);
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.min(200, Math.max(10, parseInt(limit, 10) || 25));
        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const safePage = Math.min(pageNum, totalPages);
        const paginatedRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

        const visibleBranches = allowedBranchIds
            ? allBranches.filter(b => allowedBranchIds.has(b.id))
            : allBranches;
        const organizations = visibleBranches.filter(b => !b.parentId);
        const subBranches = visibleBranches.filter(b => Boolean(b.parentId));

        const modeSet = new Set(['Cash', 'Credit', 'eSewa', 'Khalti', 'Bank Transfer', 'Reseller - Cash', 'Reseller - Credit', 'Reseller - eSewa']);
        paymentMethodRows.forEach(m => { if (m.name) modeSet.add(m.name); });
        enriched.forEach(r => { if (r.paymentMode) modeSet.add(r.paymentMode); });

        return res.json({
            success: true,
            data: {
                isGlobal: !req.branchId,
                allowedColumns: getPermittedReportColumns(req, 'invoices'),
                summary,
                rows: paginatedRows,
                pagination: { page: safePage, limit: pageSize, total, totalPages },
                breakdowns: {
                    byOrganizationBranch: Array.from(byOrgBranchMap.values()).sort((a, b) => b.totalAmount - a.totalAmount),
                    byPaymentMode: Array.from(byPayModeMap.values()).sort((a, b) => b.amount - a.amount),
                    byDate: Array.from(byDateMap.values()).sort((a, b) => b.date.localeCompare(a.date))
                },
                filterOptions: {
                    organizations,
                    subBranches,
                    plans: allPlans,
                    packages: allPackages,
                    paymentModes: Array.from(modeSet).sort()
                }
            }
        });
    } catch (err) {
        return next(err);
    }
}

async function getUserActivityLogsReport(req, res, next) {
    try {
        const { startDate, endDate, userId, branchId, action, search } = req.query;
        const prisma = req.prisma;
        const ispId = req.ispId;

        const where = {};
        if (startDate || endDate) {
            where.timestamp = {};
            if (startDate) where.timestamp.gte = new Date(`${String(startDate).slice(0, 10)}T00:00:00+05:45`);
            if (endDate) where.timestamp.lte = new Date(`${String(endDate).slice(0, 10)}T23:59:59.999+05:45`);
        }

        if (userId && userId !== 'ALL' && !isNaN(Number(userId))) {
            where.userId = Number(userId);
        }

        if (action && action !== 'ALL') {
            where.action = { contains: String(action).trim() };
        }

        const userFilter = {
            NOT: [
                { email: { endsWith: '@customer.portal' } },
                { role: { is: { name: 'Customer' } } }
            ]
        };
        if (ispId) userFilter.ispId = Number(ispId);
        if (branchId && branchId !== 'ALL' && !isNaN(Number(branchId))) {
            userFilter.branchId = Number(branchId);
        } else if (req.branchId) {
            userFilter.branchId = Number(req.branchId);
        }
        if (Object.keys(userFilter).length > 0) {
            where.user = userFilter;
        }

        const logs = await prisma.auditLog.findMany({
            where,
            include: {
                user: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        role: { select: { name: true } },
                        branch: { select: { name: true } }
                    }
                }
            },
            orderBy: { timestamp: 'desc' },
            take: 10000
        });

        const classifyCategory = (act, url = '') => {
            const u = `${String(act || '')} ${String(url || '')}`.toUpperCase();
            if (/RENEW|EXTEND|GRACE|PAUSE|SUBSCRIPTION/.test(u)) return 'Renewal / Subscription';
            if (/PAY|INVOICE|ORDER|BILL|SETTLEMENT|DISCOUNT|CREDIT|WALLET|TOPUP|ADJUST|CANCEL/.test(u)) return 'Billing / Recharge';
            if (/TICKET/.test(u)) return 'Support Ticket';
            if (/TASK/.test(u)) return 'Field Task';
            if (/INVENTORY|DRUM|STOCK|DEVICE|OLT|ONT|SPLITTER/.test(u)) return 'Inventory / Network';
            if (/LOGIN|LOGOUT|AUTH|PASSWORD/.test(u)) return 'Auth / Security';
            if (/CUSTOMER|LEAD|DROP_WIRE|DROPWIRE|RADIUS|PPP|MAC|NOTE/.test(u)) return 'Customer / Service';
            if (/SETTING|ROLE|USER|BRANCH|PERMISSION/.test(u)) return 'Admin / Settings';
            return 'Other';
        };

        const safeJsonParse = (raw) => {
            if (!raw) return null;
            if (typeof raw === 'object') return raw;
            try {
                const parsed = JSON.parse(raw);
                return parsed && typeof parsed === 'object' ? parsed : null;
            } catch (_) {
                return null;
            }
        };

        // Pre-parse logs, filter out noisy read-only lookups (like POST /customer/by-phone), and collect customerIds for friendly names
        const parsedLogs = [];
        const customerIdsToLookup = new Set();
        for (const l of logs) {
            const obj = safeJsonParse(l.details);
            const urlStr = String(obj?.url || '').trim();
            const actStr = String(l.action || '').trim();
            const actUpper = actStr.toUpperCase();

            // Skip noisy read-only lookup endpoints that are not real user modifications
            if (
                /^POST\s+BY[-_]?PHONE$/i.test(actStr) ||
                /\/customer\/by-phone\b/i.test(urlStr) ||
                /\/check-username\b/i.test(urlStr)
            ) {
                continue;
            }

            const custIdFromObj = obj?.customerId ? Number(obj.customerId) : null;
            const custIdFromUrl = (() => {
                const m = urlStr.match(/\/customers?\/(\d+)\b/i);
                return m ? Number(m[1]) : null;
            })();
            const resolvedCustomerId = custIdFromObj || custIdFromUrl || null;
            if (resolvedCustomerId && Number.isFinite(resolvedCustomerId)) {
                customerIdsToLookup.add(resolvedCustomerId);
            }

            parsedLogs.push({ log: l, obj, urlStr, actStr, actUpper, resolvedCustomerId });
        }

        const customerMap = new Map();
        if (customerIdsToLookup.size > 0) {
            const custRows = await prisma.customer.findMany({
                where: { id: { in: Array.from(customerIdsToLookup) } },
                select: {
                    id: true,
                    customerUniqueId: true,
                    lead: { select: { firstName: true, middleName: true, lastName: true } },
                    connectionUsers: { where: { isDeleted: false }, take: 1, select: { username: true } }
                }
            }).catch(() => []);
            for (const c of custRows) {
                const fullName = [c.lead?.firstName, c.lead?.middleName, c.lead?.lastName].filter(Boolean).join(' ').trim();
                const uname = c.connectionUsers?.[0]?.username || c.customerUniqueId || '';
                const label = fullName
                    ? `${fullName}${uname ? ` (${uname})` : ''}`
                    : (uname || `Customer #${c.id}`);
                customerMap.set(c.id, label);
            }
        }

        const formatChangeSnippets = (obj) => {
            if (!obj || typeof obj !== 'object') return [];
            const changes = [];
            if (obj.previousStatus && obj.newStatus && obj.previousStatus !== obj.newStatus) {
                changes.push(`Status: ${obj.previousStatus} → ${obj.newStatus}`);
            }
            if (obj.oldStatus && obj.newStatus && obj.oldStatus !== obj.newStatus) {
                changes.push(`Status: ${obj.oldStatus} → ${obj.newStatus}`);
            }
            if (obj.previousTotal !== undefined && obj.newTotal !== undefined && obj.previousTotal !== obj.newTotal) {
                changes.push(`Total: NPR ${obj.previousTotal} → NPR ${obj.newTotal}`);
            }
            if (obj.previousAmount !== undefined && obj.newAmount !== undefined && obj.previousAmount !== obj.newAmount) {
                changes.push(`Amount: NPR ${obj.previousAmount} → NPR ${obj.newAmount}`);
            }
            if (obj.oldUsername && obj.newUsername && obj.oldUsername !== obj.newUsername) {
                changes.push(`Username: ${obj.oldUsername} → ${obj.newUsername}`);
            }
            if (obj.oldMac && obj.newMac && obj.oldMac !== obj.newMac) {
                changes.push(`MAC: ${obj.oldMac} → ${obj.newMac}`);
            }
            if (obj.oldValue !== undefined && obj.newValue !== undefined && obj.oldValue !== obj.newValue) {
                changes.push(`${obj.field || 'Value'}: ${obj.oldValue} → ${obj.newValue}`);
            }
            if (obj.changes && typeof obj.changes === 'object' && !Array.isArray(obj.changes)) {
                for (const [k, v] of Object.entries(obj.changes).slice(0, 5)) {
                    if (v && typeof v === 'object' && ('from' in v || 'old' in v || 'before' in v)) {
                        const fromVal = v.from ?? v.old ?? v.before ?? '-';
                        const toVal = v.to ?? v.new ?? v.after ?? '-';
                        changes.push(`${k}: ${fromVal} → ${toVal}`);
                    } else if (v !== undefined && v !== null && typeof v !== 'object') {
                        changes.push(`${k}: ${v}`);
                    }
                }
            }
            if (obj.before && obj.after && typeof obj.before === 'object' && typeof obj.after === 'object') {
                const keys = new Set([...Object.keys(obj.before), ...Object.keys(obj.after)]);
                for (const k of keys) {
                    if (['updatedAt', 'createdAt', 'password', 'passwordHash'].includes(k)) continue;
                    const bv = obj.before[k];
                    const av = obj.after[k];
                    if (bv !== av && typeof bv !== 'object' && typeof av !== 'object') {
                        changes.push(`${k}: ${bv ?? '-'} → ${av ?? '-'}`);
                    }
                    if (changes.length >= 5) break;
                }
            }
            return changes;
        };

        const humanizeEntry = ({ log, obj, urlStr, actStr, actUpper, resolvedCustomerId }) => {
            const custLabel = resolvedCustomerId ? (customerMap.get(resolvedCustomerId) || `Customer #${resolvedCustomerId}`) : (obj?.customerName || obj?.username || '');
            const ticketMatch = urlStr.match(/\/tickets\/(\d+)\b/i);
            const ticketId = obj?.ticketId || (ticketMatch ? ticketMatch[1] : null);
            const taskMatch = urlStr.match(/\/tasks\/(\d+)\b/i);
            const taskId = obj?.taskId || (taskMatch ? taskMatch[1] : null);
            const orderMatch = urlStr.match(/\/orders\/(\d+)\b/i);
            const orderId = obj?.orderId || (orderMatch ? orderMatch[1] : null);
            const invoiceLabel = obj?.invoiceId ? `Invoice #${obj.invoiceId}` : (orderId ? `Order #${orderId}` : '');
            const amt = obj?.amount ?? obj?.totalAmount ?? obj?.paidAmount ?? obj?.previousTotal ?? '';
            const amtText = amt !== '' && amt !== null && amt !== undefined && !isNaN(Number(amt)) ? `NPR ${Number(amt).toLocaleString('en-IN')}` : '';
            const modeText = obj?.paymentMethod || obj?.paymentMode || '';
            const reasonText = obj?.reason || obj?.note || obj?.cancelReason || '';
            const changeSnippets = formatChangeSnippets(obj);

            let friendlyAction = actStr.replace(/_/g, ' ');
            let target = invoiceLabel || (ticketId ? `Ticket #${ticketId}` : (taskId ? `Task #${taskId}` : custLabel));
            let sentence = '';

            // 1. Specific URL-based HTTP audit middleware logs
            if (/\/connectionusers\/\d+\/password/i.test(urlStr)) {
                friendlyAction = 'Changed RADIUS Password';
                target = custLabel || target;
                sentence = `Updated RADIUS login password for ${custLabel || 'customer'}`;
            } else if (/\/connectionusers\/\d+\/username/i.test(urlStr)) {
                friendlyAction = 'Changed RADIUS Username';
                target = custLabel || target;
                sentence = `Updated RADIUS username for ${custLabel || 'customer'}`;
            } else if (/\/tickets\/\d+\/comments/i.test(urlStr)) {
                friendlyAction = 'Commented on Ticket';
                target = `Ticket #${ticketId}`;
                sentence = `Added a comment on Support Ticket #${ticketId}`;
            } else if (/\/customers?\/\d+\/notes/i.test(urlStr)) {
                friendlyAction = 'Added Customer Note';
                target = custLabel;
                sentence = `Added a note on ${custLabel}`;
            } else if (/\/customers?\/\d+\/devices/i.test(urlStr)) {
                const verb = obj?.method === 'DELETE' ? 'Removed' : (obj?.method === 'PUT' ? 'Updated' : 'Assigned');
                friendlyAction = `${verb} Customer Device`;
                target = custLabel;
                sentence = `${verb} hardware/device for ${custLabel}`;
            } else if (/\/radius\/.*mac|unbind-mac|mac-reset/i.test(urlStr) || /MAC/.test(actUpper)) {
                friendlyAction = 'Updated MAC Binding';
                target = custLabel || obj?.username || target;
                sentence = `Updated/reset RADIUS MAC binding for ${custLabel || obj?.username || 'customer'}`;
            } else if (/disconnect/i.test(urlStr) || /DISCONNECT/.test(actUpper)) {
                friendlyAction = 'Disconnected Session';
                target = custLabel || obj?.username || target;
                sentence = `Disconnected active RADIUS session for ${custLabel || obj?.username || 'customer'}`;
            } else if (/FIRST_INVOICE_FULL_SETTLEMENT/i.test(actUpper) || /full-settle/i.test(urlStr)) {
                friendlyAction = '100% First-Invoice Settlement';
                sentence = `Settled ${invoiceLabel || 'first invoice'} to NPR 0${custLabel ? ` for ${custLabel}` : ''}${obj?.previousTotal ? ` (Previous: NPR ${obj.previousTotal})` : ''}`;
            } else if (/RENEW/i.test(actUpper) || /\/renew\b/i.test(urlStr)) {
                friendlyAction = 'Renewed Subscription';
                sentence = `Renewed package${custLabel ? ` for ${custLabel}` : ''}${amtText ? ` (${amtText})` : ''}${modeText ? ` via ${modeText}` : ''}`;
            } else if (/PAY|ORDER_PAID/i.test(actUpper) || /\/pay\b/i.test(urlStr)) {
                friendlyAction = 'Collected Payment';
                sentence = `Marked ${invoiceLabel || 'invoice'} as Paid${custLabel ? ` for ${custLabel}` : ''}${amtText ? ` (${amtText})` : ''}${modeText ? ` via ${modeText}` : ''}`;
            } else if (/CANCEL/i.test(actUpper) || /\/cancel\b/i.test(urlStr)) {
                friendlyAction = 'Cancelled Invoice';
                sentence = `Cancelled ${invoiceLabel || 'invoice'}${custLabel ? ` for ${custLabel}` : ''}`;
            } else if (/DISCOUNT|ADJUST/i.test(actUpper) || /\/adjustments\b|\/discount\b/i.test(urlStr)) {
                friendlyAction = 'Adjusted / Discounted Invoice';
                sentence = `Updated items or applied discount on ${invoiceLabel || 'invoice'}${custLabel ? ` for ${custLabel}` : ''}`;
            } else if (/DROP_WIRE|drop-wire/i.test(actUpper + ' ' + urlStr)) {
                friendlyAction = 'Updated Drop Wire';
                target = custLabel || target;
                sentence = `Updated Drop Wire length/billing for ${custLabel || 'customer'}`;
            } else if (/^PUT\s+CUSTOMER/i.test(actStr) || (obj?.method === 'PUT' && /^\/customers?\/\d+$/i.test(urlStr))) {
                friendlyAction = 'Updated Customer Profile';
                target = custLabel;
                sentence = `Updated profile details for ${custLabel}`;
            } else if (/^POST\s+CUSTOMER/i.test(actStr) || (obj?.method === 'POST' && /^\/customers?$/i.test(urlStr))) {
                friendlyAction = 'Created Customer';
                target = custLabel || target;
                sentence = `Created new customer${custLabel ? `: ${custLabel}` : ''}`;
            } else if (ticketId && obj?.method) {
                const verb = obj.method === 'DELETE' ? 'Deleted' : (obj.method === 'PUT' || obj.method === 'PATCH' ? 'Updated' : 'Created');
                friendlyAction = `${verb} Ticket`;
                target = `Ticket #${ticketId}`;
                sentence = `${verb} Support Ticket #${ticketId}`;
            } else if (taskId && obj?.method) {
                const verb = obj.method === 'DELETE' ? 'Deleted' : (obj.method === 'PUT' || obj.method === 'PATCH' ? 'Updated' : 'Created');
                friendlyAction = `${verb} Task`;
                target = `Task #${taskId}`;
                sentence = `${verb} Field Task #${taskId}`;
            } else if (obj?.action && obj?.resource) {
                // Clean generic HTTP audit middleware entry (never output raw JSON)
                const cleanVerb = String(obj.action).trim();
                const cleanRes = String(obj.resource).replace(/[-_]/g, ' ').trim();
                friendlyAction = `${cleanVerb} ${cleanRes}`;
                sentence = `${cleanVerb} ${cleanRes}${custLabel ? ` for ${custLabel}` : ''}${invoiceLabel ? ` (${invoiceLabel})` : ''}`;
            } else {
                // Named audit action (e.g. ORDER_BILLING_SYNCED, WALLET_TOPUP, etc.)
                friendlyAction = actStr
                    .toLowerCase()
                    .replace(/_/g, ' ')
                    .replace(/\b\w/g, (ch) => ch.toUpperCase());
                const parts = [];
                if (custLabel) parts.push(`Customer: ${custLabel}`);
                if (invoiceLabel) parts.push(invoiceLabel);
                if (amtText) parts.push(`Amount: ${amtText}`);
                if (modeText) parts.push(`Mode: ${modeText}`);
                sentence = parts.length ? `${friendlyAction} — ${parts.join(', ')}` : friendlyAction;
            }

            const extraNotes = [];
            if (changeSnippets.length > 0) extraNotes.push(`Changes: ${changeSnippets.join('; ')}`);
            if (reasonText) extraNotes.push(`Note: ${reasonText}`);
            if (extraNotes.length > 0) {
                sentence = `${sentence} | ${extraNotes.join(' | ')}`;
            }

            return {
                timestamp: log.timestamp ? new Date(log.timestamp).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu' }) : '',
                userName: log.user?.name || (log.userId ? `User #${log.userId}` : 'System'),
                userEmail: log.user?.email || '',
                role: log.user?.role?.name || '',
                branch: log.user?.branch?.name || 'Head Office',
                category: classifyCategory(actStr, urlStr),
                action: friendlyAction,
                target: String(target || ''),
                amount: amt !== '' && amt !== null && amt !== undefined ? String(amt) : '',
                details: sentence,
                ip: log.ip || ''
            };
        };

        const searchLower = String(search || '').trim().toLowerCase();

        const reportData = parsedLogs
            .map(humanizeEntry)
            .filter(r => {
                if (!searchLower) return true;
                return `${r.userName} ${r.userEmail} ${r.branch} ${r.category} ${r.action} ${r.target} ${r.details}`.toLowerCase().includes(searchLower);
            });

        const headers = {
            timestamp: 'Date & Time',
            userName: 'User Name',
            userEmail: 'Email',
            role: 'Role',
            branch: 'Branch',
            category: 'Category',
            action: 'Action',
            target: 'Target / Ref',
            amount: 'Amount (NPR)',
            details: 'Details',
            ip: 'IP Address'
        };

        return exportRows(req, res, 'User Activity Logs Report', 'user_activity_logs', reportData, headers);
    } catch (err) {
        return next(err);
    }
}

async function getFullSettlementsReport(req, res, next) {
    try {
        const { startDate, endDate, branchId, userId, search } = req.query;
        const prisma = req.prisma;
        const ispId = req.ispId;

        const orderWhere = {
            isDeleted: false,
            paymentId: { contains: '100% Settlement' },
            customer: { ispId: Number(ispId) }
        };

        if (startDate || endDate) {
            orderWhere.updatedAt = {};
            if (startDate) orderWhere.updatedAt.gte = new Date(`${String(startDate).slice(0, 10)}T00:00:00+05:45`);
            if (endDate) orderWhere.updatedAt.lte = new Date(`${String(endDate).slice(0, 10)}T23:59:59.999+05:45`);
        }

        const effectiveBranchId = (branchId && branchId !== 'ALL' && !isNaN(Number(branchId)))
            ? Number(branchId)
            : (req.branchId ? Number(req.branchId) : null);
        if (effectiveBranchId) {
            orderWhere.customer.OR = [
                { branchId: effectiveBranchId },
                { subBranchId: effectiveBranchId }
            ];
        }

        const [orders, auditLogs] = await Promise.all([
            prisma.customerOrderManagement.findMany({
                where: orderWhere,
                include: {
                    items: true,
                    packagePrice: {
                        select: {
                            packageName: true,
                            packageDuration: true,
                            packagePlanDetails: { select: { planName: true } }
                        }
                    },
                    customer: {
                        select: {
                            id: true,
                            customerUniqueId: true,
                            lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
                            branch: { select: { id: true, name: true, parent: { select: { name: true } } } },
                            subBranch: { select: { id: true, name: true, parent: { select: { name: true } } } },
                            connectionUsers: { take: 1, select: { username: true } }
                        }
                    }
                },
                orderBy: { updatedAt: 'desc' },
                take: 10000
            }),
            prisma.auditLog.findMany({
                where: { action: 'FIRST_INVOICE_100_PERCENT_SETTLEMENT' },
                include: {
                    user: { select: { id: true, name: true, email: true } }
                },
                orderBy: { timestamp: 'desc' },
                take: 10000
            })
        ]);

        const auditByOrderId = new Map();
        for (const log of auditLogs) {
            try {
                const parsed = typeof log.details === 'string' ? JSON.parse(log.details) : log.details;
                const oid = Number(parsed?.orderId);
                if (oid && !auditByOrderId.has(oid)) {
                    auditByOrderId.set(oid, {
                        timestamp: log.timestamp,
                        userId: log.userId,
                        userName: log.user?.name || (log.userId ? `User #${log.userId}` : 'System'),
                        userEmail: log.user?.email || '',
                        previousTotal: parsed?.previousTotal ?? '',
                        reason: parsed?.reason || ''
                    });
                }
            } catch (_) {}
        }

        const filterUserId = userId && userId !== 'ALL' && !isNaN(Number(userId)) ? Number(userId) : null;
        const searchLower = String(search || '').trim().toLowerCase();
        const isSuperAdmin = Boolean(req.isSystemAdmin || req.user?.isSuperAdmin || String(req.user?.role?.name || '').toLowerCase().includes('super'));

        const reportData = orders
            .map(o => {
                const audit = auditByOrderId.get(o.id) || null;
                if (filterUserId && audit?.userId !== filterUserId) return null;

                const l = o.customer?.lead;
                const customerName = [l?.firstName, l?.middleName, l?.lastName].filter(Boolean).join(' ') || `Customer #${o.customerId}`;
                const username = o.customer?.connectionUsers?.[0]?.username || o.customer?.customerUniqueId || '';
                const branchObj = o.customer?.subBranch || o.customer?.branch;
                const orgName = branchObj?.parent?.name || o.customer?.branch?.name || 'Head Office';
                const branchName = branchObj?.name || 'Head Office';
                const pkgLabel = [
                    o.packagePrice?.packagePlanDetails?.planName || o.packagePrice?.packageName || '',
                    o.packagePrice?.packageDuration || ''
                ].filter(Boolean).join(' - ');
                const itemsSummary = (o.items || []).map(it => it.itemName).filter(Boolean).join(', ');
                const settledAt = audit?.timestamp || o.updatedAt || o.orderDate;

                const row = {
                    settledAt: settledAt ? new Date(settledAt).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu' }) : '',
                    invoiceNumber: o.invoiceId || `INV-${o.id}`,
                    orderId: o.id,
                    customerName,
                    customerUniqueId: o.customer?.customerUniqueId || String(o.customerId),
                    username,
                    ...(isSuperAdmin ? { phone: l?.phoneNumber || '' } : {}),
                    organization: orgName,
                    branch: branchName,
                    packageName: pkgLabel,
                    previousAmount: audit?.previousTotal !== '' && audit?.previousTotal !== undefined ? Number(audit.previousTotal) : '',
                    settledAmount: Number(o.totalAmount || 0),
                    items: itemsSummary,
                    reason: audit?.reason || '',
                    settledBy: audit?.userName || 'N/A',
                    settledByEmail: audit?.userEmail || '',
                    accountingSync: 'Not Sent (100% Settlement)'
                };

                if (searchLower) {
                    const hay = `${row.invoiceNumber} ${row.orderId} ${row.customerName} ${row.username} ${row.branch} ${row.reason} ${row.settledBy} ${row.items}`.toLowerCase();
                    if (!hay.includes(searchLower)) return null;
                }
                return row;
            })
            .filter(Boolean);

        const headers = {
            settledAt: 'Settled Date & Time',
            invoiceNumber: 'Invoice #',
            orderId: 'Order ID',
            customerName: 'Customer Name',
            customerUniqueId: 'Customer ID',
            username: 'Username',
            ...(isSuperAdmin ? { phone: 'Phone' } : {}),
            organization: 'Organization',
            branch: 'Branch',
            packageName: 'Package',
            previousAmount: 'Previous Amount (NPR)',
            settledAmount: 'Settled Amount (NPR)',
            items: 'Invoice Items',
            reason: 'Reason / Note',
            settledBy: 'Settled By',
            accountingSync: 'Accounting Sync'
        };

        return exportRows(req, res, `100% First-Invoice Settlement Report (Total: ${reportData.length})`, 'full_settlements_report', reportData, headers);
    } catch (err) {
        return next(err);
    }
}

async function getWalletTransactionsReport(req, res, next) {
    try {
        const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
        const prisma = req.prisma;
        const ispId = Number(req.ispId);
        await ensureFinanceSchemaOnce(prisma);

        const {
            startDate,
            endDate,
            branchId,
            organizationId,
            status,
            transactionType,
            paymentMode,
            userId,
            search
        } = req.query;

        const txTypeFilter = String(transactionType || status || 'ALL').trim().toUpperCase();
        const payModeFilter = String(paymentMode || 'ALL').trim().toUpperCase();
        const filterUserId = userId && userId !== 'ALL' && !isNaN(Number(userId)) ? Number(userId) : null;
        const searchLower = String(search || '').trim().toLowerCase();

        // Branch isolation
        const roleLower = String(req.user?.role || '').trim().toLowerCase();
        const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
        const canSeeCompany = !req.branchId && (
            ['administrator', 'admin', 'super admin', 'superadmin', 'isp_admin', 'isp admin', 'global manager', 'global finance', 'finance', 'account', 'accounts', 'accountant'].includes(roleLower) ||
            perms.includes('nav_finance_company_wallet')
        );

        const branches = await prisma.branch.findMany({
            where: { ispId, isDeleted: false },
            select: { id: true, name: true, code: true, parentId: true }
        });
        const branchById = new Map(branches.map(b => [b.id, b]));

        const collectDescendants = (rootId) => {
            const set = new Set([Number(rootId)]);
            let changed = true;
            while (changed) {
                changed = false;
                for (const b of branches) {
                    if (b.parentId && set.has(b.parentId) && !set.has(b.id)) {
                        set.add(b.id);
                        changed = true;
                    }
                }
            }
            return set;
        };

        let allowedBranchIds = null;
        if (req.branchId) {
            allowedBranchIds = collectDescendants(req.branchId);
        }

        const effectiveBranchId = (branchId && branchId !== 'ALL' && !isNaN(Number(branchId)))
            ? Number(branchId)
            : null;
        const effectiveOrgId = (organizationId && organizationId !== 'ALL' && !isNaN(Number(organizationId)))
            ? Number(organizationId)
            : null;

        const whereClauses = ['ispId = ?'];
        const params = [ispId];

        if (startDate) {
            whereClauses.push('createdAt >= ?');
            params.push(new Date(`${String(startDate).slice(0, 10)}T00:00:00+05:45`));
        }
        if (endDate) {
            whereClauses.push('createdAt <= ?');
            params.push(new Date(`${String(endDate).slice(0, 10)}T23:59:59.999+05:45`));
        }
        if (txTypeFilter !== 'ALL') {
            whereClauses.push('transactionType = ?');
            params.push(txTypeFilter);
        }
        if (payModeFilter !== 'ALL') {
            whereClauses.push('UPPER(paymentMethod) = ?');
            params.push(payModeFilter);
        }
        if (filterUserId) {
            whereClauses.push('performedById = ?');
            params.push(filterUserId);
        }

        const rawTx = await prisma.$queryRawUnsafe(
            `SELECT * FROM \`wallet_transactions\` WHERE ${whereClauses.join(' AND ')} ORDER BY createdAt DESC, id DESC LIMIT 10000`,
            ...params
        );

        const orderIds = [...new Set((Array.isArray(rawTx) ? rawTx : []).map(t => Number(t.orderId)).filter(id => !isNaN(id) && id > 0))];
        const orders = orderIds.length
            ? await prisma.customerOrderManagement.findMany({
                where: { id: { in: orderIds } },
                select: {
                    id: true,
                    invoiceId: true,
                    totalAmount: true,
                    paymentId: true,
                    customer: {
                        select: {
                            id: true,
                            customerUniqueId: true,
                            lead: { select: { firstName: true, middleName: true, lastName: true } },
                            connectionUsers: { where: { isDeleted: false }, take: 1, select: { username: true } }
                        }
                    }
                }
            })
            : [];
        const orderById = new Map(orders.map(o => [o.id, o]));

        const orgScopeSet = effectiveOrgId ? collectDescendants(effectiveOrgId) : null;
        const branchScopeSet = effectiveBranchId ? collectDescendants(effectiveBranchId) : null;

        const round2 = (v) => (v === null || v === undefined ? '' : Math.round(Number(v) * 100) / 100);

        const reportData = (Array.isArray(rawTx) ? rawTx : [])
            .map((tx) => {
                if (!canSeeCompany && tx.transactionType === 'COMPANY_DEPOSIT') return null;

                const fromBId = tx.fromBranchId ? Number(tx.fromBranchId) : null;
                const toBId = tx.toBranchId ? Number(tx.toBranchId) : null;

                if (allowedBranchIds) {
                    const touchesAllowed = (fromBId && allowedBranchIds.has(fromBId)) || (toBId && allowedBranchIds.has(toBId));
                    if (!touchesAllowed) return null;
                }
                if (orgScopeSet) {
                    const touchesOrg = (fromBId && orgScopeSet.has(fromBId)) || (toBId && orgScopeSet.has(toBId));
                    if (!touchesOrg) return null;
                }
                if (branchScopeSet) {
                    const touchesBranch = (fromBId && branchScopeSet.has(fromBId)) || (toBId && branchScopeSet.has(toBId));
                    if (!touchesBranch) return null;
                }

                const fromBranch = fromBId ? branchById.get(fromBId) : null;
                const toBranch = toBId ? branchById.get(toBId) : null;
                const fromLabel = tx.fromEntityType === 'COMPANY'
                    ? (canSeeCompany ? 'Company Main Account' : 'Head Office')
                    : tx.fromEntityType === 'EXTERNAL_GATEWAY'
                        ? (String(tx.paymentMethod || '').toUpperCase() === 'NEPALPAY_QR'
                            ? 'NEPALPAY QR'
                            : (tx.paymentMethod ? `${tx.paymentMethod} Gateway` : 'Payment Gateway'))
                        : tx.fromEntityType === 'EXTERNAL'
                            ? 'External Deposit'
                            : tx.fromEntityType === 'CUSTOMER'
                                ? 'Customer'
                                : (fromBranch?.name || (fromBId ? `Branch #${fromBId}` : (tx.paymentMethod || '-')));
                const toLabel = (tx.toEntityType === 'COMPANY' || tx.toEntityType === 'ISP')
                    ? 'Company Main Account'
                    : tx.toEntityType === 'CUSTOMER'
                        ? 'Customer'
                        : (toBranch?.name || (toBId ? `Branch #${toBId}` : '-'));

                const order = tx.orderId ? orderById.get(Number(tx.orderId)) : null;
                const lead = order?.customer?.lead;
                const custName = [lead?.firstName, lead?.middleName, lead?.lastName].filter(Boolean).join(' ').trim();
                const custUsername = order?.customer?.connectionUsers?.[0]?.username || order?.customer?.customerUniqueId || '';
                const customerDisplay = custName ? (custUsername ? `${custName} / ${custUsername}` : custName) : (custUsername || 'N/A');

                const invRef = order?.invoiceId ? String(order.invoiceId) : (tx.orderId ? `#${tx.orderId}` : '');
                const tType = String(tx.transactionType || '').toUpperCase();
                let typeDisplay = tType;
                let creditAmt = 0;
                let debitAmt = 0;
                let balBefore = '';
                let balAfter = '';

                if (tType === 'COMPANY_DEPOSIT') {
                    typeDisplay = 'Company Deposit';
                    creditAmt = round2(tx.amount);
                    balBefore = round2(tx.toBalanceBefore);
                    balAfter = round2(tx.toBalanceAfter);
                } else if (tType === 'COMPANY_TO_ORG' || tType === 'ORG_TO_BRANCH') {
                    typeDisplay = tType === 'COMPANY_TO_ORG' ? 'Balance Load (Company -> Org)' : 'Balance Load (Org -> Branch)';
                    creditAmt = round2(tx.amount);
                    // For branch/org view, show receiver balance; if filtering by sender, show sender balance
                    const viewingSender = branchScopeSet && fromBId && branchScopeSet.has(fromBId) && (!toBId || !branchScopeSet.has(toBId));
                    if (viewingSender) {
                        creditAmt = 0;
                        debitAmt = -round2(tx.amount);
                        balBefore = tx.fromEntityType === 'COMPANY' && !canSeeCompany ? '' : round2(tx.fromBalanceBefore);
                        balAfter = tx.fromEntityType === 'COMPANY' && !canSeeCompany ? '' : round2(tx.fromBalanceAfter);
                    } else {
                        balBefore = round2(tx.toBalanceBefore);
                        balAfter = round2(tx.toBalanceAfter);
                    }
                } else if (tType === 'RECHARGE_DEDUCTION') {
                    typeDisplay = invRef ? `Invoice - ${invRef}` : 'Customer Recharge';
                    debitAmt = -round2(tx.amount);
                    balBefore = tx.fromEntityType === 'COMPANY' && !canSeeCompany ? '' : round2(tx.fromBalanceBefore);
                    balAfter = tx.fromEntityType === 'COMPANY' && !canSeeCompany ? '' : round2(tx.fromBalanceAfter);
                } else if (tType === 'INVOICE_CANCEL_REFUND' || tType.includes('REFUND')) {
                    typeDisplay = invRef ? `Refund - Invoice ${invRef}` : 'Refund';
                    creditAmt = round2(tx.amount);
                    balBefore = tx.toEntityType === 'COMPANY' && !canSeeCompany ? '' : round2(tx.toBalanceBefore);
                    balAfter = tx.toEntityType === 'COMPANY' && !canSeeCompany ? '' : round2(tx.toBalanceAfter);
                } else {
                    creditAmt = round2(tx.amount);
                    balBefore = round2(tx.toBalanceBefore ?? tx.fromBalanceBefore);
                    balAfter = round2(tx.toBalanceAfter ?? tx.fromBalanceAfter);
                }

                const sourceLabel = order?.paymentId
                    ? `${order.paymentId}`
                    : (tx.paymentMethod || 'CASH');

                const row = {
                    dateTime: tx.createdAt ? new Date(tx.createdAt).toLocaleString('en-GB', { timeZone: 'Asia/Kathmandu' }) : '',
                    transactionType: typeDisplay,
                    customer: customerDisplay,
                    walletFlow: `${fromLabel} -> ${toLabel}`,
                    creditAmount: creditAmt || '',
                    debitAmount: debitAmt || '',
                    balanceBefore: balBefore,
                    balanceAfter: balAfter,
                    invoiceAmount: order ? round2(order.totalAmount) : '',
                    paymentSource: sourceLabel,
                    referenceNumber: tx.referenceNumber || '',
                    performedBy: tx.performedByName || 'System',
                    notes: tx.notes || ''
                };

                if (searchLower) {
                    const hay = `${row.dateTime} ${row.transactionType} ${row.customer} ${row.walletFlow} ${row.paymentSource} ${row.referenceNumber} ${row.performedBy} ${row.notes}`.toLowerCase();
                    if (!hay.includes(searchLower)) return null;
                }
                return row;
            })
            .filter(Boolean);

        const headers = {
            dateTime: 'Date & Time',
            transactionType: 'Particulars',
            customer: 'Customer / Username',
            walletFlow: 'From -> To Wallet',
            creditAmount: 'Credit (+)',
            debitAmount: 'Debit (-)',
            balanceBefore: 'Balance Before',
            balanceAfter: 'Balance After',
            invoiceAmount: 'Invoice Amount',
            paymentSource: 'Payment / Source',
            referenceNumber: 'Reference No.',
            performedBy: 'Performed By',
            notes: 'Notes'
        };

        return exportRows(req, res, `Wallet Transactions Ledger Report (Total: ${reportData.length})`, 'wallet_transactions_report', reportData, headers);
    } catch (err) {
        return next(err);
    }
}

module.exports = {
    getTasksReport,
    getTicketsReport,
    getInventoryReport,
    getDrumsReport,
    getUsersPerformanceReport,
    getUserActivityLogsReport,
    getFullSettlementsReport,
    getWalletTransactionsReport,
    getBranchesReport,
    getOverviewReport,
    getLeadsReport,
    getCustomersReport,
    getYeastarLogsReport,
    getAsteriskLogsReport,
    getSmsLogsReport,
    getExternalPaymentsReport,
    getCollectionsReport,
    getInvoicesReport,
    exportRows,
    convertToCSV,
    sendExcelResponse,
    sendPDFResponse,
    getIspInfo,
    withIspRows
};
