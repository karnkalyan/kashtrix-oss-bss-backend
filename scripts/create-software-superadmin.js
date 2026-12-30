#!/usr/bin/env node
/**
 * CLI to create or update the hidden Platform Super Admin user ("Software Team")
 * who bypasses all permission/branch checks, stays hidden from user lists,
 * and can configure Platform Setup (menus, pages, service names, permitted items).
 *
 * Usage:
 *   node scripts/create-software-superadmin.js
 *   node scripts/create-software-superadmin.js --email support@simulcast.com.np --password "..." --name "Software Team"
 */

require('dotenv').config();
const bcrypt = require('bcrypt');
const prisma = require('../prisma/client.js');
const { ensureFinanceSchemaOnce } = require('../src/utils/ensureFinanceSchema');
const { ensureUiPermissions } = require('../src/controllers/roles.controller');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const [k, inlineV] = arg.slice(2).split('=');
      if (inlineV !== undefined) {
        out[k] = inlineV;
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        out[k] = argv[++i];
      } else {
        out[k] = 'true';
      }
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const email = String(args.email || 'support@simulcast.com.np').trim().toLowerCase();
  const name = String(args.name || 'Software Team').trim();
  const password = String(args.password || 'Simulcast@Support#2026');
  const requestedIspId = args.ispId ? Number(args.ispId) : null;

  await ensureFinanceSchemaOnce(prisma);
  await ensureUiPermissions(prisma);

  const isp = requestedIspId
    ? await prisma.iSP.findUnique({ where: { id: requestedIspId }, select: { id: true, companyName: true } })
    : await prisma.iSP.findFirst({ orderBy: { id: 'asc' }, select: { id: true, companyName: true } });

  if (!isp) {
    throw new Error('No ISP record found in database.');
  }

  let superRole = await prisma.role.findFirst({
    where: {
      name: { in: ['Super Admin', 'SuperAdmin', 'Administrator', 'Admin'] }
    },
    orderBy: { id: 'asc' }
  });

  if (!superRole) {
    superRole = await prisma.role.create({
      data: { name: 'Super Admin', isActive: true }
    });
  }

  // Ensure the role holds all available permissions
  const allPerms = await prisma.permission.findMany({ select: { id: true } });
  if (allPerms.length > 0) {
    await prisma.role.update({
      where: { id: superRole.id },
      data: {
        isActive: true,
        permissions: { set: allPerms.map((p) => ({ id: p.id })) }
      }
    });
  }

  const passwordHash = await bcrypt.hash(password, 10);

  const existing = await prisma.user.findUnique({ where: { email } });
  let user;
  if (existing) {
    user = await prisma.user.update({
      where: { id: existing.id },
      data: {
        name,
        passwordHash,
        roleId: superRole.id,
        ispId: isp.id,
        branchId: null,
        status: 'active',
        isDeleted: false,
        isPlatformSuperAdmin: true
      },
      select: { id: true, email: true, name: true, ispId: true, roleId: true, isPlatformSuperAdmin: true, status: true }
    });
    // Clear any leftover per-user permission denials
    await prisma.userPermission.deleteMany({ where: { userId: existing.id } });
  } else {
    user = await prisma.user.create({
      data: {
        email,
        name,
        passwordHash,
        roleId: superRole.id,
        ispId: isp.id,
        branchId: null,
        status: 'active',
        isDeleted: false,
        isPlatformSuperAdmin: true
      },
      select: { id: true, email: true, name: true, ispId: true, roleId: true, isPlatformSuperAdmin: true, status: true }
    });
  }

  console.log('\n[create-software-superadmin] Hidden Platform Super Admin ready:');
  console.table([user]);
  console.log(`ISP: ${isp.companyName} (#${isp.id}) | Password: ${password}`);
  process.exit(0);
}

main().catch((err) => {
  console.error('[create-software-superadmin] Error:', err.message);
  process.exit(1);
});
