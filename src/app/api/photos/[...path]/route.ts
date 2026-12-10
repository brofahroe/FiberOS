import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { canAccessCity } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import {
  getAllowedPhotoRemotePath,
  getFileFromNextcloud,
} from '@/lib/nextcloud';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: NextRequest,
  { params }: { params: { path: string[] } }
) {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    const rawPath = params.path.join('/');
    const allowedPhoto = getAllowedPhotoRemotePath(rawPath);
    if (!allowedPhoto) {
      return new NextResponse('Photo not found', { status: 404 });
    }

    const cluster = await prisma.cluster.findUnique({
      where: { id: allowedPhoto.clusterId },
      select: { kabupaten: true },
    });
    if (!cluster || !canAccessCity(currentUser, cluster.kabupaten)) {
      return new NextResponse('Photo not found', { status: 404 });
    }

    const nextcloudRes = await getFileFromNextcloud(allowedPhoto.remotePath);

    if (!nextcloudRes || !nextcloudRes.body) {
      return new NextResponse('Photo not found', { status: 404 });
    }

    const contentType = nextcloudRes.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!contentType || !['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      return new NextResponse('Unsupported photo type', { status: 415 });
    }
    const contentLength = nextcloudRes.headers.get('content-length');

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    };

    if (contentLength) {
      headers['Content-Length'] = contentLength;
    }

    return new NextResponse(nextcloudRes.body, {
      status: 200,
      headers,
    });
  } catch (error: unknown) {
    console.error('Error streaming photo from Nextcloud:', error);
    return new NextResponse('Error loading photo', { status: 500 });
  }
}

