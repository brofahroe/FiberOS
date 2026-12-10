'use server';

import { prisma } from '@/lib/prisma';
import { revalidatePath } from 'next/cache';
import {
  getAllowedPhotoRemotePath,
  uploadFileToNextcloud,
} from '@/lib/nextcloud';
import { backupDatabaseToNextcloud, ensureDatabaseRestoredFromNextcloud } from '@/lib/dbSync';
import sitelistData from '@/data/sitelist.json';
import { DEFAULT_BOQ_WORK_ITEMS, sortWorkItems } from '@/lib/progressCalculator';
import { getCurrentUser } from '@/lib/auth';
import {
  canAccessCity,
  canEditOrDeleteDailyReport,
  hasAllCitiesAccess,
  hasAnyDailyInputAccess,
} from '@/lib/permissions';
import {
  appendTeamToExcelFile,
  formatTimPelaksanaName,
  getMasterTeams,
  type TimPelaksanaOption,
} from '@/lib/timPelaksana';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function decodeImageDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) return null;

  const mimeType = match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > MAX_PHOTO_BYTES) return null;
  if (buffer.toString('base64') !== match[2]) return null;

  const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isWebp =
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (
    (mimeType === 'image/jpeg' && !isJpeg) ||
    (mimeType === 'image/png' && !isPng) ||
    (mimeType === 'image/webp' && !isWebp)
  ) {
    return null;
  }

  return { mimeType, buffer };
}

function normalizeToDdMmmYy(dateStr: string): string {
  const trimmed = (dateStr || '').trim();
  const parts = trimmed.split('-');
  if (parts.length === 3 && isNaN(Number(parts[1]))) {
    const dayNum = parseInt(parts[0], 10);
    const monthMatch = MONTHS_SHORT.find((m) => m.toLowerCase() === parts[1].toLowerCase());
    const yr = parts[2].slice(-2);
    if (!isNaN(dayNum) && monthMatch) {
      return `${String(dayNum).padStart(2, '0')}-${monthMatch}-${yr}`;
    }
  }
  if (parts.length === 3 && parts[0].length === 4) {
    const year = parts[0].slice(-2);
    const mIdx = parseInt(parts[1], 10) - 1;
    const dayNum = parseInt(parts[2], 10);
    if (!isNaN(dayNum) && mIdx >= 0 && mIdx < 12) {
      return `${String(dayNum).padStart(2, '0')}-${MONTHS_SHORT[mIdx]}-${year}`;
    }
  }
  return trimmed;
}

function getDateVariants(dateStr: string): string[] {
  const canonical = normalizeToDdMmmYy(dateStr);
  const parts = canonical.split('-');
  if (parts.length === 3) {
    const dayNum = parseInt(parts[0], 10);
    if (!isNaN(dayNum)) {
      const padded = `${String(dayNum).padStart(2, '0')}-${parts[1]}-${parts[2]}`;
      const unpadded = `${dayNum}-${parts[1]}-${parts[2]}`;
      return Array.from(new Set([dateStr.trim(), canonical, padded, unpadded]));
    }
  }
  return Array.from(new Set([dateStr.trim(), canonical]));
}

function parseReportDateTimestamp(dateStr: string): number {
  const canonical = normalizeToDdMmmYy(dateStr);
  const parts = canonical.split('-');
  if (parts.length === 3 && isNaN(Number(parts[1]))) {
    const day = parseInt(parts[0], 10);
    const mIdx = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === parts[1].toLowerCase());
    const yrRaw = parseInt(parts[2], 10);
    const year = yrRaw < 100 ? 2000 + yrRaw : yrRaw;
    if (!isNaN(day) && mIdx >= 0 && !isNaN(year)) {
      return Date.UTC(year, mIdx, day);
    }
  }
  const parsed = Date.parse(dateStr);
  return isNaN(parsed) ? 0 : parsed;
}

async function resolveOrProvisionCluster(clusterIdOrCode: string) {
  if (!clusterIdOrCode) return null;

  // 1. Try direct ID lookup
  let cluster = await prisma.cluster.findUnique({
    where: { id: clusterIdOrCode },
    include: {
      workItems: {
        include: { progressList: true },
        orderBy: { sortOrder: 'asc' },
      },
    },
  });

  if (cluster) return cluster;

  // 2. Match against sitelist.json or existing clusters by name/code
  const lower = clusterIdOrCode.trim().toLowerCase();
  const matchedSite = sitelistData.sites.find(
    (s) =>
      s.clusterId.toLowerCase() === lower ||
      s.shortName.toLowerCase() === lower ||
      s.clusterName.toLowerCase() === lower ||
      s.emrSiteCode.toLowerCase() === lower
  );

  const allClusters = await prisma.cluster.findMany({
    include: {
      workItems: {
        include: { progressList: true },
        orderBy: { sortOrder: 'asc' },
      },
    },
  });

  cluster =
    allClusters.find((c) => {
      const cName = c.name.trim().toLowerCase();
      const cStripped = cName.replace(/^kel(urahan)?\.?\s+/i, '').replace(/\s+blora$/i, '').trim();
      const cCode = (c.code || '').trim().toLowerCase();
      if (cName === lower || cStripped === lower || cCode === lower) return true;
      if (matchedSite) {
        return (
          cName === matchedSite.shortName.toLowerCase() ||
          cStripped === matchedSite.shortName.toLowerCase() ||
          cName === matchedSite.clusterName.toLowerCase() ||
          cCode === matchedSite.clusterId.toLowerCase()
        );
      }
      return false;
    }) || null;

  if (cluster) return cluster;

  // 3. Auto-provision if found in sitelist.json but not yet in DB
  if (matchedSite) {
    let project = await prisma.project.findFirst();
    if (!project) {
      project = await prisma.project.create({
        data: {
          code: 'BLA-KEDUNGTUBAN',
          name: 'GCI',
          description: 'Proyek FTTH Rollout GCI',
        },
      });
    }

    const newCluster = await prisma.cluster.create({
      data: {
        projectId: project.id,
        name: matchedSite.shortName,
        code: matchedSite.clusterId,
        emrSiteCode: matchedSite.emrSiteCode,
        subfeederId: matchedSite.subfeederId,
        clusterName: matchedSite.clusterName,
        oltName: matchedSite.oltName,
        kecamatan: matchedSite.kecamatan || '-',
        kabupaten: matchedSite.kabupaten || 'Blora',
        homePasses: 0,
      },
    });

    const defaultWorkItems = DEFAULT_BOQ_WORK_ITEMS;

    for (const wi of defaultWorkItems) {
      await prisma.workItem.create({
        data: {
          clusterId: newCluster.id,
          scope: wi.scope,
          workType: wi.workType,
          category: wi.category,
          subCategory: wi.subCategory,
          weight: wi.weight,
          itemName: wi.itemName,
          unit: wi.unit,
          boq: 0,
          status: 'ONGOING',
          sortOrder: wi.sortOrder,
        },
      });
    }

    return prisma.cluster.findUnique({
      where: { id: newCluster.id },
      include: {
        workItems: {
          include: { progressList: true },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });
  }

  return null;
}

export async function getClusterItemsForForm(clusterId: string) {
  const currentUser = await getCurrentUser();
  if (!currentUser || !hasAnyDailyInputAccess(currentUser.permissions)) {
    return null;
  }

  await ensureDatabaseRestoredFromNextcloud();
  const cluster = await resolveOrProvisionCluster(clusterId);

  if (!cluster || !canAccessCity(currentUser, cluster.kabupaten)) return null;

  const items = sortWorkItems(cluster.workItems).map((item) => {
    const installed = item.progressList.reduce((sum, p) => sum + p.quantity, 0);
    const isDone = item.status === 'DONE';
    const remaining = isDone ? 0 : Math.max(0, item.boq - installed);
    const status = item.status || (remaining === 0 && item.boq > 0 ? 'DONE' : 'ONGOING');
    return {
      id: item.id,
      scope: item.scope || 'CLUSTER',
      workType: item.workType || 'CW',
      category: item.category,
      subCategory: item.subCategory,
      weight: item.weight || 0,
      itemName: item.itemName,
      unit: item.unit,
      boq: item.boq,
      installed: installed,
      remaining: remaining,
      status: status,
    };
  });

  return {
    cluster: {
      id: cluster.id,
      name: cluster.name,
      homePasses: cluster.homePasses,
      projectType: cluster.projectType || 'CLUSTER_SF',
    },
    items,
  };
}

export async function submitDailyProgress(data: {
  clusterId: string;
  reportDate: string;
  reporterName: string;
  teamName: string;
  weather?: string;
  notes?: string;
  photoBase64List?: string[];
  items: Array<{ workItemId: string; quantity: number }>;
}) {
  const teamName = typeof data.teamName === 'string' ? data.teamName.trim() : '';
  if (!teamName) {
    return { success: false, error: 'Nama Tim Pelaksana wajib diisi.' };
  }

  const currentUser = await getCurrentUser();
  if (!currentUser) {
    return { success: false, error: 'Sesi login tidak valid. Silakan login kembali.' };
  }
  if (!hasAnyDailyInputAccess(currentUser.permissions)) {
    return { success: false, error: 'Akses ditolak: Anda tidak memiliki izin Input Harian.' };
  }
  const verifiedReporterName = currentUser.fullName || currentUser.username;

  try {
    await ensureDatabaseRestoredFromNextcloud();
    // Resolve clusterId in case a sitelist code was passed
    const resolvedCluster = await resolveOrProvisionCluster(data.clusterId);
    if (!resolvedCluster) {
      return { success: false, error: 'Cluster tidak ditemukan.' };
    }
    if (!canAccessCity(currentUser, resolvedCluster.kabupaten)) {
      return {
        success: false,
        error: `Akses ditolak: Anda tidak memiliki akses untuk Kota "${resolvedCluster.kabupaten || 'Blora'}".`,
      };
    }
    const targetClusterId = resolvedCluster.id;

    if (!Array.isArray(data.items) || data.items.length === 0) {
      return { success: false, error: 'Minimal satu item pekerjaan wajib dipilih.' };
    }

    const workItemIds = Array.from(new Set(data.items.map((item) => item.workItemId)));
    if (
      workItemIds.some((id) => !id || typeof id !== 'string') ||
      data.items.some(
        (item) => !Number.isFinite(item.quantity) || item.quantity < 0
      )
    ) {
      return { success: false, error: 'Data item progres tidak valid.' };
    }

    const targetWorkItems = await prisma.workItem.findMany({
      where: {
        id: { in: workItemIds },
        clusterId: targetClusterId,
      },
      select: { id: true, itemName: true, status: true },
    });
    if (targetWorkItems.length !== workItemIds.length) {
      return {
        success: false,
        error: 'Terdapat item pekerjaan yang tidak termasuk dalam cluster tujuan.',
      };
    }
    const workItemsById = new Map(targetWorkItems.map((item) => [item.id, item]));

    const canonicalDate = normalizeToDdMmmYy(data.reportDate);
    const dateVariants = getDateVariants(data.reportDate);

    // Find if report already exists for this cluster, date (either dd-mmm-yy or d-mmm-yy), and team
    const existingReport = await prisma.dailyReport.findFirst({
      where: {
        clusterId: targetClusterId,
        reportDate: { in: dateVariants },
        teamName,
      },
      include: { items: true },
    });

    if (existingReport) {
      if (!canEditOrDeleteDailyReport(currentUser, existingReport.reporterName)) {
        return {
          success: false,
          error: `Akses ditolak: Laporan ini dibuat oleh "${existingReport.reporterName || 'Pengawas lain'}". Anda tidak memiliki izin mengeditnya.`,
        };
      }
    } else if (!currentUser.permissions.dailyInputCreate) {
      return {
        success: false,
        error: 'Akses ditolak: Anda tidak memiliki izin menambah input harian baru.',
      };
    }

    const existingQtyMap = new Map<string, number>();
    if (existingReport) {
      existingReport.items.forEach((it) => existingQtyMap.set(it.workItemId, it.quantity));
    }

    // Check if any item to submit is already marked as DONE and attempting to add new volume
    for (const item of data.items) {
      const prevQty = existingQtyMap.get(item.workItemId) || 0;
      if (item.quantity > prevQty) {
        const workItem = workItemsById.get(item.workItemId);
        if (workItem?.status === 'DONE') {
          return {
            success: false,
            error: `Item "${workItem.itemName}" sudah berstatus DONE (Final) dan tidak boleh ada penambahan volume lagi.`,
          };
        }
      }
    }

    // Process photos with Nextcloud cloud storage
    const savedPhotoPaths: string[] = [];
    if (data.photoBase64List && data.photoBase64List.length > 0) {
      for (let i = 0; i < data.photoBase64List.length; i++) {
        const photoStr = data.photoBase64List[i];

        if (photoStr.startsWith('/api/photos/')) {
          const allowedPhoto = getAllowedPhotoRemotePath(photoStr.slice('/api/photos/'.length));
          if (!allowedPhoto || allowedPhoto.clusterId !== targetClusterId) {
            return { success: false, error: 'Path foto tidak valid untuk cluster ini.' };
          }
          savedPhotoPaths.push(photoStr);
          continue;
        }

        const decodedImage = decodeImageDataUrl(photoStr);
        if (decodedImage) {
          const ext =
            decodedImage.mimeType === 'image/png'
              ? 'png'
              : decodedImage.mimeType === 'image/webp'
              ? 'webp'
              : 'jpg';
          const fileName = `doc-${Date.now()}-${i}.${ext}`;

          const uploadRes = await uploadFileToNextcloud({
            buffer: decodedImage.buffer,
            fileName,
            subFolder: targetClusterId,
            contentType: decodedImage.mimeType,
          });

          if (!uploadRes.success) {
            return { success: false, error: uploadRes.error || 'Gagal mengunggah foto.' };
          }
          savedPhotoPaths.push(uploadRes.url);
        } else {
          return { success: false, error: 'Format foto tidak didukung atau file rusak.' };
        }
      }
    }

    let report;
    if (existingReport) {
      // Update existing report details (replace notes and photos cleanly so edit mode doesn't duplicate)
      report = await prisma.dailyReport.update({
        where: { id: existingReport.id },
        data: {
          reportDate: canonicalDate,
          reporterName: verifiedReporterName,
          teamName,
          weather: data.weather || existingReport.weather,
          notes: data.notes !== undefined ? data.notes : existingReport.notes,
          photos:
            data.photoBase64List !== undefined
              ? savedPhotoPaths.length > 0
                ? JSON.stringify(savedPhotoPaths)
                : null
              : existingReport.photos,
        },
      });
    } else {
      // Create new daily report
      report = await prisma.dailyReport.create({
        data: {
          clusterId: targetClusterId,
          reportDate: canonicalDate,
          reporterName: verifiedReporterName,
          teamName,
          weather: data.weather,
          notes: data.notes,
          photos: savedPhotoPaths.length > 0 ? JSON.stringify(savedPhotoPaths) : null,
        },
      });
    }

    // Upsert items progress (use set/replace so edits overwrite correctly)
    for (const item of data.items) {
      if (item.quantity > 0) {
        await prisma.dailyProgressItem.upsert({
          where: {
            dailyReportId_workItemId: {
              dailyReportId: report.id,
              workItemId: item.workItemId,
            },
          },
          update: {
            quantity: item.quantity,
          },
          create: {
            dailyReportId: report.id,
            workItemId: item.workItemId,
            quantity: item.quantity,
          },
        });
      } else {
        // If user set quantity to 0 in edit mode, remove it from progress
        await prisma.dailyProgressItem.deleteMany({
          where: {
            dailyReportId: report.id,
            workItemId: item.workItemId,
          },
        });
      }
    }

    await backupDatabaseToNextcloud();

    revalidatePath('/');
    revalidatePath('/matrix');
    revalidatePath('/clusters');
    revalidatePath('/sitelist');

    return { success: true, message: 'Laporan progres harian berhasil disimpan!' };
  } catch (error: any) {
    console.error('Error submitting daily progress:', error);
    return { success: false, error: error.message || 'Gagal menyimpan progres' };
  }
}

export async function getDailyReportTeams(clusterId: string, reportDate: string) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || !hasAnyDailyInputAccess(currentUser.permissions)) {
      return {
        success: false,
        teams: [] as string[],
        previousTeams: [] as Array<{ teamName: string; lastDate: string }>,
        error: 'Akses ditolak.',
      };
    }
    const targetCluster = await prisma.cluster.findUnique({
      where: { id: clusterId },
      select: { kabupaten: true },
    });
    if (targetCluster && !canAccessCity(currentUser, targetCluster.kabupaten)) {
      return {
        success: false,
        teams: [] as string[],
        previousTeams: [] as Array<{ teamName: string; lastDate: string }>,
        error: 'Akses ditolak untuk wilayah Kota cluster ini.',
      };
    }

    const dateVariants = getDateVariants(reportDate);
    const dateVariantSet = new Set(dateVariants.map((d) => d.toLowerCase()));
    const selectedDateTs = parseReportDateTimestamp(reportDate);

    const reports = await prisma.dailyReport.findMany({
      where: { clusterId, teamName: { not: null } },
      select: { teamName: true, reportDate: true, updatedAt: true },
    });

    const teamsOnDateSet = new Set<string>();
    const historyMap = new Map<
      string,
      {
        teamName: string;
        hasBefore: boolean;
        lastBeforeTs: number;
        lastBeforeDate: string;
        lastAnyTs: number;
        lastAnyDate: string;
        updatedAtMs: number;
      }
    >();

    for (const r of reports) {
      const name = r.teamName?.trim() || '';
      if (!name) continue;
      const canonicalDate = normalizeToDdMmmYy(r.reportDate);
      const isSelectedDate =
        dateVariantSet.has(r.reportDate.trim().toLowerCase()) ||
        dateVariantSet.has(canonicalDate.toLowerCase());

      if (isSelectedDate) {
        teamsOnDateSet.add(name);
        continue;
      }

      const ts = parseReportDateTimestamp(r.reportDate);
      const isBefore = selectedDateTs > 0 ? ts < selectedDateTs : true;
      const upd = r.updatedAt.getTime();
      const existing = historyMap.get(name);

      if (!existing) {
        historyMap.set(name, {
          teamName: name,
          hasBefore: isBefore,
          lastBeforeTs: isBefore ? ts : -1,
          lastBeforeDate: isBefore ? canonicalDate : '',
          lastAnyTs: ts,
          lastAnyDate: canonicalDate,
          updatedAtMs: upd,
        });
      } else {
        if (isBefore && (!existing.hasBefore || ts >= existing.lastBeforeTs)) {
          existing.hasBefore = true;
          existing.lastBeforeTs = ts;
          existing.lastBeforeDate = canonicalDate;
        }
        if (ts >= existing.lastAnyTs) {
          existing.lastAnyTs = ts;
          existing.lastAnyDate = canonicalDate;
        }
        if (upd > existing.updatedAtMs) {
          existing.updatedAtMs = upd;
        }
      }
    }

    const teams = Array.from(teamsOnDateSet).sort((a, b) => a.localeCompare(b));
    const previousTeams = Array.from(historyMap.values())
      .filter((item) => !teamsOnDateSet.has(item.teamName))
      .sort((a, b) => {
        if (a.hasBefore !== b.hasBefore) return a.hasBefore ? -1 : 1;
        const tsDiff = (b.hasBefore ? b.lastBeforeTs : b.lastAnyTs) - (a.hasBefore ? a.lastBeforeTs : a.lastAnyTs);
        if (tsDiff !== 0) return tsDiff;
        return b.updatedAtMs - a.updatedAtMs;
      })
      .map((item) => ({
        teamName: item.teamName,
        lastDate: item.hasBefore ? item.lastBeforeDate : item.lastAnyDate,
      }));

    return {
      success: true,
      teams,
      previousTeams,
    };
  } catch (error: any) {
    console.error('Error fetching report teams:', error);
    return {
      success: false,
      teams: [] as string[],
      previousTeams: [] as Array<{ teamName: string; lastDate: string }>,
      error: error.message || 'Gagal memuat daftar tim.',
    };
  }
}

export async function getExistingDailyReport(clusterId: string, reportDate: string, teamName: string) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || !hasAnyDailyInputAccess(currentUser.permissions)) {
      return { exists: false, report: null, canEdit: false };
    }

    const normalizedTeamName = teamName.trim();
    if (!normalizedTeamName) return { exists: false, report: null, canEdit: false };

    const dateVariants = getDateVariants(reportDate);
    const report = await prisma.dailyReport.findFirst({
      where: {
        clusterId,
        reportDate: { in: dateVariants },
        teamName: normalizedTeamName,
      },
      include: {
        cluster: { select: { kabupaten: true } },
        items: true,
      },
    });

    if (!report) return { exists: false, report: null, canEdit: false };
    if (!canAccessCity(currentUser, report.cluster.kabupaten)) {
      return { exists: false, report: null, canEdit: false, error: 'Akses wilayah Kota ditolak.' };
    }

    return {
      exists: true,
      canEdit: canEditOrDeleteDailyReport(currentUser, report.reporterName),
      report: {
        id: report.id,
        reporterName: report.reporterName || '',
        teamName: report.teamName || normalizedTeamName,
        weather: report.weather || 'Cerah',
        notes: report.notes || '',
        photos: report.photos ? JSON.parse(report.photos) : [],
        items: report.items.map((it) => ({
          workItemId: it.workItemId,
          quantity: it.quantity,
        })),
      },
    };
  } catch (error: any) {
    console.error('Error getting existing report:', error);
    return { exists: false, canEdit: false, error: error.message };
  }
}

export async function updateDailyCellProgress(
  clusterId: string,
  workItemId: string,
  reportDate: string,
  newQuantity: number,
  newReportDate?: string
) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || currentUser.permissions.dailyInputEditScope === 'NONE') {
      return {
        success: false,
        error: 'Akses ditolak: Anda tidak memiliki izin mengoreksi data progres harian.',
      };
    }

    const targetCluster = await prisma.cluster.findUnique({
      where: { id: clusterId },
      select: { kabupaten: true },
    });
    if (!targetCluster || !canAccessCity(currentUser, targetCluster.kabupaten)) {
      return { success: false, error: 'Akses wilayah Kota ditolak.' };
    }

    const targetWorkItem = await prisma.workItem.findFirst({
      where: { id: workItemId, clusterId },
      select: { id: true },
    });
    if (!targetWorkItem) {
      return {
        success: false,
        error: 'Item pekerjaan tidak termasuk dalam cluster tujuan.',
      };
    }

    const canonicalDate = normalizeToDdMmmYy(reportDate);
    const targetCanonicalDate = newReportDate ? normalizeToDdMmmYy(newReportDate) : canonicalDate;
    const isMovingDate = targetCanonicalDate !== canonicalDate;
    const dateVariants = getDateVariants(reportDate);

    const reportsForOldDate = await prisma.dailyReport.findMany({
      where: {
        clusterId,
        reportDate: { in: dateVariants },
      },
      orderBy: { updatedAt: 'desc' },
    });

    for (const r of reportsForOldDate) {
      if (!canEditOrDeleteDailyReport(currentUser, r.reporterName)) {
        return {
          success: false,
          error: `Akses ditolak: Laporan pada ${canonicalDate} dibuat oleh "${r.reporterName || 'Pengawas lain'}".`,
        };
      }
    }

    const oldReportIds = reportsForOldDate.map((r) => r.id);

    // If user is moving this cell to a different date, remove it from the old date first
    if (isMovingDate && oldReportIds.length > 0) {
      await prisma.dailyProgressItem.deleteMany({
        where: {
          dailyReportId: { in: oldReportIds },
          workItemId,
        },
      });

      // Clean up any old report that now has 0 items left
      for (const oldRepId of oldReportIds) {
        const remainingCount = await prisma.dailyProgressItem.count({
          where: { dailyReportId: oldRepId },
        });
        if (remainingCount === 0) {
          await prisma.dailyReport.delete({ where: { id: oldRepId } });
        }
      }
    }

    const targetVariants = getDateVariants(targetCanonicalDate);
    const reportsForTargetDate = isMovingDate
      ? await prisma.dailyReport.findMany({
          where: {
            clusterId,
            reportDate: { in: targetVariants },
          },
          orderBy: { updatedAt: 'desc' },
        })
      : reportsForOldDate;

    // 1. Find or create primary DailyReport for the target date
    let report = reportsForTargetDate[0] || null;

    if (!report && newQuantity > 0) {
      report = await prisma.dailyReport.create({
        data: {
          clusterId,
          reportDate: targetCanonicalDate,
          reporterName: 'Supervisor Lapangan',
          teamName: 'Tim FTTH Blora',
          notes: 'Koreksi progres via Matriks',
        },
      });
    } else if (report) {
      await prisma.dailyReport.update({
        where: { id: report.id },
        data: {
          reportDate: targetCanonicalDate,
          updatedAt: new Date(),
        },
      });
    }

    const allTargetReportIds = reportsForTargetDate.map((r) => r.id);
    if (report && !allTargetReportIds.includes(report.id)) {
      allTargetReportIds.push(report.id);
    }

    // 2. If newQuantity <= 0, delete the item across all reports for this cluster & date
    if (newQuantity <= 0) {
      if (allTargetReportIds.length > 0) {
        await prisma.dailyProgressItem.deleteMany({
          where: {
            dailyReportId: { in: allTargetReportIds },
            workItemId,
          },
        });

        // Clean up any report that now has 0 items left so empty date columns don't remain
        for (const repId of allTargetReportIds) {
          const remainingCount = await prisma.dailyProgressItem.count({
            where: { dailyReportId: repId },
          });
          if (remainingCount === 0) {
            await prisma.dailyReport.delete({ where: { id: repId } });
          }
        }
      }
    } else if (report) {
      // Remove any duplicate entries on secondary reports of the same date so total matches newQuantity
      const secondaryReportIds = allTargetReportIds.filter((id) => id !== report.id);
      if (secondaryReportIds.length > 0) {
        await prisma.dailyProgressItem.deleteMany({
          where: {
            dailyReportId: { in: secondaryReportIds },
            workItemId,
          },
        });
      }

      // 3. Upsert with the exact newQuantity on the primary report
      await prisma.dailyProgressItem.upsert({
        where: {
          dailyReportId_workItemId: {
            dailyReportId: report.id,
            workItemId,
          },
        },
        update: {
          quantity: newQuantity,
        },
        create: {
          dailyReportId: report.id,
          workItemId,
          quantity: newQuantity,
        },
      });
    }

    await backupDatabaseToNextcloud();

    revalidatePath('/');
    revalidatePath('/matrix');
    revalidatePath('/clusters');
    revalidatePath('/sitelist');

    return {
      success: true,
      canonicalDate: targetCanonicalDate,
      message: `Progres tanggal ${targetCanonicalDate} berhasil diperbarui.`,
    };
  } catch (error: any) {
    console.error('Error updating cell progress:', error);
    return { success: false, error: error.message || 'Gagal memperbarui progres cell.' };
  }
}

export async function deleteDailyReportByDate(clusterId: string, reportDate: string, teamName: string) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || currentUser.permissions.dailyInputEditScope === 'NONE') {
      return { success: false, error: 'Akses ditolak: Anda tidak memiliki izin menghapus laporan.' };
    }

    const normalizedTeamName = teamName.trim();
    if (!normalizedTeamName) {
      return { success: false, error: 'Nama Tim Pelaksana wajib diisi untuk menghapus laporan.' };
    }

    const dateVariants = getDateVariants(reportDate);
    const report = await prisma.dailyReport.findFirst({
      where: {
        clusterId,
        reportDate: { in: dateVariants },
        teamName: normalizedTeamName,
      },
      include: {
        cluster: { select: { kabupaten: true } },
      },
    });

    if (!report) {
      return { success: false, error: 'Laporan tidak ditemukan.' };
    }
    if (!canAccessCity(currentUser, report.cluster.kabupaten)) {
      return { success: false, error: 'Akses wilayah Kota ditolak.' };
    }
    if (!canEditOrDeleteDailyReport(currentUser, report.reporterName)) {
      return {
        success: false,
        error: `Akses ditolak: Laporan ini dibuat oleh "${report.reporterName || 'Pengawas lain'}". Anda hanya diizinkan menghapus laporan milik sendiri.`,
      };
    }

    // Delete progress items first (cascade will handle it, but explicit delete is safe)
    await prisma.dailyProgressItem.deleteMany({
      where: { dailyReportId: report.id },
    });

    await prisma.dailyReport.delete({
      where: { id: report.id },
    });

    await backupDatabaseToNextcloud();

    revalidatePath('/');
    revalidatePath('/matrix');
    revalidatePath('/clusters');
    revalidatePath('/sitelist');

    return { success: true, message: `Laporan progres tanggal ${reportDate} berhasil dihapus.` };
  } catch (error: any) {
    console.error('Error deleting daily report:', error);
    return { success: false, error: error.message || 'Gagal menghapus laporan.' };
  }
}

export async function renameDailyReportTeam(input: {
  reportId: string;
  newTeamName: string;
  scope?: 'SINGLE' | 'CLUSTER' | 'ALL';
}) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || currentUser.permissions.dailyInputEditScope === 'NONE') {
      return { success: false, error: 'Akses ditolak: Anda tidak memiliki izin mengubah nama tim.' };
    }

    const newTeamName = input.newTeamName.trim();
    if (!newTeamName) {
      return { success: false, error: 'Nama Tim Pelaksana baru wajib diisi.' };
    }

    const source = await prisma.dailyReport.findUnique({
      where: { id: input.reportId },
      include: {
        cluster: { select: { name: true, kabupaten: true } },
      },
    });

    if (!source) {
      return { success: false, error: 'Laporan tidak ditemukan.' };
    }
    if (!canAccessCity(currentUser, source.cluster.kabupaten)) {
      return { success: false, error: 'Akses wilayah Kota ditolak.' };
    }
    if (!canEditOrDeleteDailyReport(currentUser, source.reporterName)) {
      return {
        success: false,
        error: `Akses ditolak: Laporan ini dibuat oleh "${source.reporterName || 'Pengawas lain'}".`,
      };
    }

    const oldTeamName = source.teamName?.trim() || '';
    if (oldTeamName === newTeamName) {
      return {
        success: true,
        updatedCount: 0,
        newTeamName,
        message: 'Nama tim sudah sama, tidak ada perubahan.',
      };
    }

    const scope = input.scope || 'SINGLE';
    const rawTargetReports =
      scope === 'SINGLE' || !oldTeamName
        ? [source]
        : await prisma.dailyReport.findMany({
            where:
              scope === 'CLUSTER'
                ? { clusterId: source.clusterId, teamName: oldTeamName }
                : { teamName: oldTeamName },
            include: {
              cluster: { select: { name: true, kabupaten: true } },
            },
          });

    const targetReports = rawTargetReports.filter(
      (rep) =>
        canAccessCity(currentUser, rep.cluster.kabupaten) &&
        canEditOrDeleteDailyReport(currentUser, rep.reporterName)
    );

    if (targetReports.length === 0) {
      return { success: false, error: 'Tidak ada laporan yang cocok untuk diubah.' };
    }

    // Check unique constraint [clusterId, reportDate, teamName] across canonical/variant dates
    const existingWithTargetName = await prisma.dailyReport.findMany({
      where: { teamName: newTeamName },
      select: { id: true, clusterId: true, reportDate: true },
    });

    const targetIds: string[] = [];
    for (const target of targetReports) {
      const variants = getDateVariants(target.reportDate);
      const conflict = existingWithTargetName.find(
        (other) =>
          other.id !== target.id &&
          other.clusterId === target.clusterId &&
          variants.includes(other.reportDate)
      );
      if (conflict) {
        return {
          success: false,
          error: `Tidak dapat mengganti ke "${newTeamName}": pada cluster ${target.cluster.name} tanggal ${target.reportDate} sudah ada laporan dengan nama tim tersebut.`,
        };
      }
      targetIds.push(target.id);
    }

    await prisma.$transaction([
      prisma.dailyReport.updateMany({
        where: { id: { in: targetIds } },
        data: { teamName: newTeamName },
      }),
    ]);

    revalidatePath('/');
    revalidatePath('/daily-input');
    revalidatePath('/matrix');
    revalidatePath('/clusters');
    revalidatePath('/sitelist');

    return {
      success: true,
      updatedCount: targetIds.length,
      newTeamName,
      message:
        targetIds.length > 1
          ? `Berhasil mengubah nama tim pada ${targetIds.length} laporan menjadi "${newTeamName}".`
          : `Nama tim berhasil diubah menjadi "${newTeamName}".`,
    };
  } catch (error: unknown) {
    console.error('Error renaming daily report team:', error);
    const errMsg = error instanceof Error ? error.message : 'Gagal mengubah nama tim laporan.';
    return { success: false, error: errMsg };
  }
}

export async function getDailyReportsHistory(limit: number = 50) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || !hasAnyDailyInputAccess(currentUser.permissions)) {
      return { success: false, reports: [], error: 'Akses ditolak.' };
    }

    const safeLimit = Number.isInteger(limit)
      ? Math.min(Math.max(limit, 1), 100)
      : 50;
    const cityFilter = hasAllCitiesAccess(currentUser)
      ? {}
      : { cluster: { kabupaten: { in: currentUser.allowedCities } } };

    const reports = await prisma.dailyReport.findMany({
      where: cityFilter,
      take: safeLimit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        clusterId: true,
        reportDate: true,
        reporterName: true,
        teamName: true,
        weather: true,
        notes: true,
        photos: true,
        createdAt: true,
        updatedAt: true,
        cluster: {
          select: { id: true, name: true, kabupaten: true },
        },
        items: {
          select: {
            id: true,
            workItemId: true,
            quantity: true,
            workItem: {
              select: { itemName: true, unit: true, scope: true, category: true },
            },
          },
        },
      },
    });

    return { success: true, reports };
  } catch (error: any) {
    console.error('Error fetching reports history:', error);
    return { success: false, reports: [] };
  }
}

export async function addMasterTeam(data: {
  timPelaksana: string;
  subcon: string;
}): Promise<{
  success: boolean;
  alreadyExists?: boolean;
  team?: TimPelaksanaOption;
  error?: string;
}> {
  const currentUser = await getCurrentUser();
  if (
    !currentUser ||
    (!currentUser.permissions.dailyInputCreate && currentUser.permissions.dailyInputEditScope === 'NONE')
  ) {
    return { success: false, error: 'Akses ditolak: Anda tidak memiliki izin menambah tim.' };
  }

  const leader = (data.timPelaksana || '').trim().replace(/\s+/g, ' ');
  const vendor = (data.subcon || '').trim().replace(/\s+/g, ' ');

  if (!leader) {
    return { success: false, error: 'Nama Tim Pelaksana wajib diisi.' };
  }
  if (!vendor) {
    return { success: false, error: 'Nama Subcon wajib diisi.' };
  }

  const formattedTim = formatTimPelaksanaName(leader, vendor);

  try {
    const existingList = await getMasterTeams();
    const matched = existingList.find(
      (item) => item.tim.trim().toLowerCase() === formattedTim.toLowerCase()
    );
    if (matched) {
      return {
        success: true,
        alreadyExists: true,
        team: matched,
      };
    }

    const created = await prisma.masterTeam.create({
      data: {
        timPelaksana: leader,
        subcon: vendor,
        tim: formattedTim,
      },
    });

    const entry: TimPelaksanaOption = {
      timPelaksana: created.timPelaksana,
      subcon: created.subcon,
      tim: created.tim,
    };

    appendTeamToExcelFile(entry);
    revalidatePath('/daily-input');

    return {
      success: true,
      alreadyExists: false,
      team: entry,
    };
  } catch (error: unknown) {
    console.error('Error adding master team:', error);
    const errMsg = error instanceof Error ? error.message : 'Gagal menambahkan tim baru.';
    return { success: false, error: errMsg };
  }
}

