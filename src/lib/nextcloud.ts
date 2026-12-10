const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function getNextcloudConfig() {
  const url = process.env.NEXTCLOUD_URL?.trim().replace(/\/$/, '');
  const user = process.env.NEXTCLOUD_USER?.trim();
  const password = process.env.NEXTCLOUD_PASSWORD;
  const directory = normalizeRemotePath(
    process.env.NEXTCLOUD_DIR?.trim().replace(/^\/|\/$/g, '') || 'foto-imple'
  );

  if (!url || !user || !password) {
    throw new Error('NEXTCLOUD_URL, NEXTCLOUD_USER, and NEXTCLOUD_PASSWORD are required.');
  }

  return {
    authHeader: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
    davBaseUrl: `${url}/remote.php/dav/files/${encodeURIComponent(user)}`,
    directory,
  };
}

function normalizeRemotePath(remotePath: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(remotePath).replace(/^\/|\/$/g, '');
  } catch {
    throw new Error('Invalid remote path.');
  }

  if (!decoded || decoded.includes('\\')) {
    throw new Error('Invalid remote path.');
  }

  const segments = decoded.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid remote path.');
  }

  return segments.join('/');
}

function encodeRemotePath(remotePath: string): string {
  return normalizeRemotePath(remotePath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function getAllowedPhotoRemotePath(remotePath: string):
  | { remotePath: string; clusterId: string }
  | null {
  try {
    const config = getNextcloudConfig();
    const cleanPath = normalizeRemotePath(remotePath);
    const directoryPrefix = `${config.directory}/`;
    if (!cleanPath.startsWith(directoryPrefix)) return null;

    const segments = cleanPath.slice(directoryPrefix.length).split('/');
    if (segments.length !== 2 || !/^[A-Za-z0-9_-]{1,100}$/.test(segments[0])) {
      return null;
    }
    if (!/\.(?:jpe?g|png|webp)$/i.test(segments[1])) return null;

    return { remotePath: cleanPath, clusterId: segments[0] };
  } catch {
    return null;
  }
}

/**
 * Ensures a directory exists in Nextcloud WebDAV
 */
export async function ensureNextcloudDir(dirPath: string): Promise<boolean> {
  const config = getNextcloudConfig();
  const cleanPath = normalizeRemotePath(dirPath);

  const parts = cleanPath.split('/');
  let current = '';

  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const url = `${config.davBaseUrl}/${encodeRemotePath(current)}/`;

    try {
      // Check with PROPFIND
      const checkRes = await fetch(url, {
        method: 'PROPFIND',
        headers: {
          Authorization: config.authHeader,
          Depth: '0',
        },
      });

      if (checkRes.status === 404) {
        // Create directory with MKCOL
        const mkRes = await fetch(url, {
          method: 'MKCOL',
          headers: {
            Authorization: config.authHeader,
          },
        });
        if (mkRes.status !== 201 && mkRes.status !== 200 && mkRes.status !== 405) {
          console.warn(`Nextcloud MKCOL status for ${current}:`, mkRes.status);
        }
      }
    } catch (err) {
      console.error(`Nextcloud error ensuring dir ${current}:`, err);
      return false;
    }
  }

  return true;
}

/**
 * Uploads a file Buffer to Nextcloud WebDAV
 */
export async function uploadFileToNextcloud({
  buffer,
  fileName,
  subFolder,
  contentType = 'image/jpeg',
}: {
  buffer: Buffer;
  fileName: string;
  subFolder?: string;
  contentType?: string;
}): Promise<{ success: boolean; url: string; remotePath: string; error?: string }> {
  try {
    const config = getNextcloudConfig();
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      throw new Error('Unsupported image type.');
    }
    if (!fileName || fileName !== fileName.trim() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fileName)) {
      throw new Error('Invalid file name.');
    }
    if (subFolder && !/^[A-Za-z0-9_-]{1,100}$/.test(subFolder)) {
      throw new Error('Invalid upload folder.');
    }

    const targetDir = subFolder ? `${config.directory}/${subFolder}` : config.directory;
    await ensureNextcloudDir(targetDir);

    const remotePath = `${targetDir}/${fileName}`;
    const targetUrl = `${config.davBaseUrl}/${encodeRemotePath(remotePath)}`;

    const res = await fetch(targetUrl, {
      method: 'PUT',
      headers: {
        Authorization: config.authHeader,
        'Content-Type': contentType,
      },
      body: new Uint8Array(buffer),
    });

    if (res.status === 201 || res.status === 204 || res.status === 200) {
      // Return the proxy URL that serves the image within FiberOS
      const proxyUrl = `/api/photos/${remotePath}`;
      return {
        success: true,
        url: proxyUrl,
        remotePath,
      };
    } else {
      const errText = await res.text().catch(() => '');
      return {
        success: false,
        url: '',
        remotePath: '',
        error: `Nextcloud upload failed with status ${res.status}: ${errText.slice(0, 200)}`,
      };
    }
  } catch (error: unknown) {
    console.error('uploadFileToNextcloud error:', error);
    const message = error instanceof Error ? error.message : 'Gagal mengunggah file ke Nextcloud';
    return {
      success: false,
      url: '',
      remotePath: '',
      error: message,
    };
  }
}

/**
 * Downloads or streams a file from Nextcloud WebDAV
 */
export async function getFileFromNextcloud(remotePath: string): Promise<Response | null> {
  try {
    const config = getNextcloudConfig();
    const cleanPath = normalizeRemotePath(remotePath);
    const allowedPhoto = getAllowedPhotoRemotePath(cleanPath);
    const backupPath = `${config.directory}/_system_db/fiberos-state.json`;
    if (!allowedPhoto && cleanPath !== backupPath) return null;
    const targetUrl = `${config.davBaseUrl}/${encodeRemotePath(cleanPath)}`;

    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Authorization: config.authHeader,
      },
    });

    if (res.status === 200) {
      return res;
    }
    return null;
  } catch (err) {
    console.error('getFileFromNextcloud error:', err);
    return null;
  }
}

/**
 * Deletes a file from Nextcloud WebDAV
 */
export async function deleteFileFromNextcloud(remotePath: string): Promise<boolean> {
  try {
    const config = getNextcloudConfig();
    const allowedPhoto = getAllowedPhotoRemotePath(remotePath);
    if (!allowedPhoto) return false;
    const targetUrl = `${config.davBaseUrl}/${encodeRemotePath(allowedPhoto.remotePath)}`;

    const res = await fetch(targetUrl, {
      method: 'DELETE',
      headers: {
        Authorization: config.authHeader,
      },
    });

    return res.status === 204 || res.status === 200;
  } catch (err) {
    console.error('deleteFileFromNextcloud error:', err);
    return false;
  }
}

