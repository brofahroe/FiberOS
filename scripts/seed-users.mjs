import crypto from 'crypto';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

async function main() {
  const username = process.env.BOOTSTRAP_ADMIN_USERNAME?.trim();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || '';

  if (!username || username.length < 3 || /\s/.test(username)) {
    throw new Error('BOOTSTRAP_ADMIN_USERNAME is required and must not contain spaces.');
  }
  if (password.length < 12) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters.');
  }

  const existing = await prisma.user.findFirst({
    where: { username: { equals: username, mode: 'insensitive' } },
    select: { id: true },
  });
  if (existing) {
    console.log(`Bootstrap admin "${username}" already exists. No changes made.`);
    return;
  }

  await prisma.user.create({
    data: {
      username,
      fullName: 'Administrator',
      jobTitle: 'Administrator',
      role: 'ADMIN',
      permissions: JSON.stringify({
        dashboardView: true,
        dailyInputView: true,
        dailyInputCreate: true,
        dailyInputEditScope: 'ALL',
        matrixView: true,
        matrixExport: true,
        matrixEditStatus: true,
        sitelistView: true,
        sitelistManage: true,
        importBoq: true,
        clustersView: true,
        clustersEdit: true,
      }),
      allowedCities: JSON.stringify(['ALL']),
      passwordHash: hashPassword(password),
      mustChangePassword: true,
    },
  });

  console.log(`Created bootstrap admin "${username}". Password change is required on first login.`);
}

main()
  .catch((err) => {
    console.error('Error seeding users:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
