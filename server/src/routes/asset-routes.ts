/**
 * S3 Asset Management API Routes
 * 
 * Provides endpoints for uploading, downloading, and managing assets in S3 storage.
 * Integrates with the polyglot persistence architecture for optimal performance.
 */

import { Hono } from 'hono';
import * as fs from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { s3_asset_service } from '../kernel/storage/s3-asset-service.js';
import { insert_asset_upload_event } from '../kernel/storage/asset-memory-service.js';
import { v4 as uuidv4 } from 'uuid';
import { generateContentHash } from '../kernel/util/content-hash-utils.js';
import { createKatraAuthMiddleware } from '../middleware/katra-auth.js';
import { ALLOWED_ASSET_UPLOAD_CONTENT_TYPES, createAssetUploadUrl } from '../services/orchestration/asset-routes-service.js';
import { getCaller } from '../kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../kernel/config/defaults.js';

const DEFAULT_UPLOAD_ROOT = '/workspace/uploads';
const MAX_DIRECT_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB decoded
const MAX_DIRECT_UPLOAD_BASE64_CHARS = Math.ceil((MAX_DIRECT_UPLOAD_BYTES * 4) / 3) + 4;

function getUploadRoot(): string {
    const configured = process.env.KATRA_WORKSPACE_UPLOAD_DIR || process.env.KATRA_UPLOAD_DIR;
    return resolvePath(configured && configured.trim() ? configured.trim() : DEFAULT_UPLOAD_ROOT);
}

function isPathInside(root: string, target: string): boolean {
    const rel = relative(root, target);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Create asset management routes
 */
export function create_assets_routes(): Hono {
    const router = new Hono();

    // Auth middleware — require valid API key (admin key only, no resolved-caller fallback)
    router.use('*', createKatraAuthMiddleware({ acceptResolvedCaller: false }));

    /**
     * POST /upload-url - Get signed URL for direct browser upload
     */
    router.post('/upload-url', async (c) => {
        try {
            const body = await c.req.json();
            const result = await createAssetUploadUrl(body);
            return c.json(result.body, result.status as any);
        } catch (error) {
            console.error('❌ Failed to generate upload URL:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to generate upload URL'
            }, 500);
        }
    });

    /**
     * GET /:asset_id/download - Get signed download URL for asset
     */
    router.get('/:asset_id/download', async (c) => {
        try {
            const asset_id = c.req.param('asset_id');
            const expires_in = parseInt(c.req.query('expires_in') || '3600');
            
            if (!asset_id) {
                return c.json({
                    success: false,
                    error: 'asset_id parameter is required'
                }, 400);
            }

            const download_data = await s3_asset_service.get_download_url(asset_id, expires_in);
            
            return c.json({
                success: true,
                data: download_data
            });
        } catch (error) {
            console.error('❌ Failed to generate download URL:', error);
            
            if (error instanceof Error && error.message.includes('not found')) {
                return c.json({
                    success: false,
                    error: 'Asset not found'
                }, 404);
            }
            
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to generate download URL'
            }, 500);
        }
    });

    /**
     * GET /browse — List assets with download URLs for the file browser
     * Must be registered BEFORE /:asset_id to avoid wildcard match
     */
    router.get('/browse', async (c) => {
        try {
            const query = c.req.query();
            const user_id = query.user_id || 'demo-user';
            const limit = query.limit ? parseInt(query.limit) : 50;

            const assets_data = await s3_asset_service.list_assets({
                user_id,
                limit,
                sort_by: 'created_at',
                sort_order: 'desc',
            });

            // Generate download URLs for each asset
            const assets_with_urls = await Promise.all(
                assets_data.assets.map(async (asset) => {
                    try {
                        const dl = await s3_asset_service.get_download_url(asset.asset_id, 3600);
                        return { ...asset, download_url: dl.download_url };
                    } catch {
                        return { ...asset, download_url: null };
                    }
                })
            );

            return c.json({
                success: true,
                data: { assets: assets_with_urls, total: assets_data.total_count },
            });
        } catch (error) {
            console.error('❌ Failed to browse assets:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to browse assets'
            }, 500);
        }
    });

    /**
     * GET /:asset_id - Get asset metadata
     */
    router.get('/:asset_id', async (c) => {
        try {
            const asset_id = c.req.param('asset_id');
            
            if (!asset_id) {
                return c.json({
                    success: false,
                    error: 'asset_id parameter is required'
                }, 400);
            }

            // This will throw if asset doesn't exist
            const download_data = await s3_asset_service.get_download_url(asset_id, 1); // 1 second expiry just to get metadata
            
            return c.json({
                success: true,
                data: {
                    metadata: download_data.metadata,
                    cdn_url: download_data.cdn_url
                }
            });
        } catch (error) {
            console.error('❌ Failed to get asset metadata:', error);
            
            if (error instanceof Error && error.message.includes('not found')) {
                return c.json({
                    success: false,
                    error: 'Asset not found'
                }, 404);
            }
            
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to get asset metadata'
            }, 500);
        }
    });

    /**
     * POST /:asset_id/download-to-workspace - Download asset from MinIO to /workspace/uploads/
     * This is the bridge that lets the agent access uploaded files on the filesystem.
     */
    router.post('/:asset_id/download-to-workspace', async (c) => {
        try {
            const asset_id = c.req.param('asset_id');
            const subdir = c.req.query('subdir') || '';

            if (!asset_id) {
                return c.json({
                    success: false,
                    error: 'asset_id parameter is required'
                }, 400);
            }

            // Validate subdir before touching the filesystem: reject traversal,
            // absolute paths and NUL bytes.
            const uploadRoot = getUploadRoot();
            if (
                typeof subdir !== 'string' ||
                subdir.includes('\0') ||
                isAbsolute(subdir) ||
                subdir.replace(/\\/g, '/').split('/').some((segment) => segment === '..')
            ) {
                return c.json({
                    success: false,
                    error: 'Invalid subdir: path traversal is not allowed'
                }, 400);
            }
            const targetDir = subdir ? resolvePath(uploadRoot, subdir) : uploadRoot;
            if (!isPathInside(uploadRoot, targetDir)) {
                return c.json({
                    success: false,
                    error: 'Invalid subdir: path traversal is not allowed'
                }, 400);
            }

            // Fetch file content from MinIO (ownership enforced in service)
            const { buffer, filename } = await s3_asset_service.get_file_content(asset_id);

            // Filename from asset metadata must be a plain basename (no traversal)
            if (
                typeof filename !== 'string' ||
                filename.length === 0 ||
                filename.includes('\0') ||
                filename.includes('/') ||
                filename.includes('\\') ||
                filename === '.' ||
                filename === '..' ||
                basename(filename) !== filename
            ) {
                return c.json({
                    success: false,
                    error: 'Invalid asset filename'
                }, 400);
            }

            // Ensure the upload root exists and every existing ancestor resolves
            // inside the real upload root (blocks symlink escapes).
            fs.mkdirSync(uploadRoot, { recursive: true });
            const uploadRootReal = fs.realpathSync(uploadRoot);
            let probe = targetDir;
            while (!fs.existsSync(probe)) {
                const parent = dirname(probe);
                if (parent === probe) break;
                probe = parent;
            }
            if (!isPathInside(uploadRootReal, fs.realpathSync(probe))) {
                return c.json({
                    success: false,
                    error: 'Invalid subdir: path traversal is not allowed'
                }, 400);
            }
            fs.mkdirSync(targetDir, { recursive: true });
            const targetDirReal = fs.realpathSync(targetDir);
            if (!isPathInside(uploadRootReal, targetDirReal)) {
                return c.json({
                    success: false,
                    error: 'Invalid subdir: path traversal is not allowed'
                }, 400);
            }

            // Write the file, refusing symlink targets that could escape the root.
            const targetPath = join(targetDir, filename);
            if (!isPathInside(targetDir, targetPath) || !isPathInside(uploadRootReal, targetDirReal)) {
                return c.json({
                    success: false,
                    error: 'Invalid target path'
                }, 400);
            }
            try {
                const existing = fs.lstatSync(targetPath);
                if (existing.isSymbolicLink() || existing.isDirectory()) {
                    return c.json({
                        success: false,
                        error: 'Invalid target path'
                    }, 400);
                }
            } catch (statError: any) {
                if (statError?.code !== 'ENOENT') throw statError;
            }
            fs.writeFileSync(targetPath, buffer, { mode: 0o600 });

            console.log(`📥 Asset downloaded to workspace: ${targetPath} (${buffer.length} bytes)`);

            return c.json({
                success: true,
                data: {
                    asset_id,
                    filename,
                    local_path: targetPath,
                    size_bytes: buffer.length,
                    content_type: await (async () => {
                        const meta = await s3_asset_service.get_asset_metadata(asset_id);
                        return meta?.content_type || 'unknown';
                    })(),
                }
            });
        } catch (error) {
            console.error('❌ Failed to download asset to workspace:', error);
            if (error instanceof Error && error.message.includes('not found')) {
                return c.json({
                    success: false,
                    error: 'Asset not found'
                }, 404);
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to download asset to workspace'
            }, 500);
        }
    });

    /**
     * DELETE /:asset_id - Delete asset
     */
    router.delete('/:asset_id', async (c) => {
        try {
            const asset_id = c.req.param('asset_id');
            
            if (!asset_id) {
                return c.json({
                    success: false,
                    error: 'asset_id parameter is required'
                }, 400);
            }

            const deletion_result = await s3_asset_service.delete_asset(asset_id);
            
            return c.json({
                success: true,
                data: {
                    asset_id,
                    deleted_from_s3: deletion_result.deleted,
                    metadata_removed: deletion_result.metadata_removed,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('❌ Failed to delete asset:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to delete asset'
            }, 500);
        }
    });

    /**
     * GET / - List assets with filtering and pagination
     */
    router.get('/', async (c) => {
        try {
            const query = c.req.query();
            
            const options = {
                user_id: query.user_id,
                session_id: query.session_id,
                content_type: query.content_type,
                tags: query.tags ? query.tags.split(',') : undefined,
                limit: query.limit ? parseInt(query.limit) : undefined,
                offset: query.offset ? parseInt(query.offset) : undefined,
                sort_by: query.sort_by as 'created_at' | 'last_accessed' | 'file_size' | undefined,
                sort_order: query.sort_order as 'asc' | 'desc' | undefined
            };
            
            const assets_data = await s3_asset_service.list_assets(options);
            
            return c.json({
                success: true,
                data: {
                    ...assets_data,
                    query_options: options,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('❌ Failed to list assets:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list assets'
            }, 500);
        }
    });

    /**
     * GET /stats/storage - Get storage usage statistics
     */
    router.get('/stats/storage', async (c) => {
        try {
            const storage_stats = await s3_asset_service.get_storage_statistics();
            
            return c.json({
                success: true,
                data: {
                    ...storage_stats,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('❌ Failed to get storage statistics:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to get storage statistics'
            }, 500);
        }
    });

    /**
     * POST /upload-direct - Proxy upload through backend to MinIO
     * Accepts JSON with base64-encoded file data. Avoids CORS and hostname issues
     * with pre-signed URLs when the client is remote.
     */
    router.post('/upload-direct', async (c) => {
        try {
            // Reject oversized bodies before buffering/parsing the JSON payload.
            const maxBodyBytes = MAX_DIRECT_UPLOAD_BASE64_CHARS + 4096;
            const declaredLength = Number(c.req.header('content-length'));
            if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
                return c.json({
                    success: false,
                    error: 'File exceeds maximum allowed size of 10MB'
                }, 413);
            }

            const body = await c.req.json();
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return c.json({
                    success: false,
                    error: 'Invalid request body'
                }, 400);
            }
            const { filename, content_type, data, session_id } = body as Record<string, unknown>;

            if (typeof filename !== 'string' || filename.trim().length === 0 || typeof data !== 'string' || !data) {
                return c.json({
                    success: false,
                    error: 'filename and data (base64) are required'
                }, 400);
            }
            if (content_type !== undefined && content_type !== null && typeof content_type !== 'string') {
                return c.json({
                    success: false,
                    error: 'Unsupported content_type'
                }, 400);
            }
            const mimeType = typeof content_type === 'string' ? content_type.trim().toLowerCase() : '';
            if (!ALLOWED_ASSET_UPLOAD_CONTENT_TYPES.includes(mimeType)) {
                return c.json({
                    success: false,
                    error: 'Unsupported content_type'
                }, 400);
            }
            if (data.length > MAX_DIRECT_UPLOAD_BASE64_CHARS) {
                return c.json({
                    success: false,
                    error: 'File exceeds maximum allowed size of 10MB'
                }, 413);
            }

            // Decode base64 to Buffer and enforce the decoded size bound.
            const fileBuffer = Buffer.from(data, 'base64');
            if (fileBuffer.length > MAX_DIRECT_UPLOAD_BYTES) {
                return c.json({
                    success: false,
                    error: 'File exceeds maximum allowed size of 10MB'
                }, 413);
            }

            // Bind the owner to the authenticated caller — never body.user_id.
            const caller = getCaller();
            const ownerUserId = caller?.user_id || DEFAULT_USER_ID;
            const uploadSessionId = typeof session_id === 'string' && session_id.trim().length > 0
                ? session_id.trim()
                : undefined;

            // Upload to MinIO via existing upload_asset method
            const result = await s3_asset_service.upload_asset(
                fileBuffer,
                filename,
                {
                    content_type: mimeType,
                    user_id: ownerUserId,
                    session_id: uploadSessionId,
                }
            );

            // Store file_upload episodic event for memory recall
            try {
                const userId = ownerUserId;
                const sessId = uploadSessionId || `upload-${Date.now()}`;
                const contentHash = generateContentHash({
                    event_type: 'file_upload',
                    content: { message: `Uploaded file: ${filename} (${(fileBuffer.length / 1024).toFixed(1)} KB, ${mimeType})` },
                    user_id: userId,
                    session_id: sessId,
                });
                await insert_asset_upload_event({
                    id: uuidv4(),
                    user_id: userId,
                    session_id: sessId,
                    event_type: 'file_upload',
                    content: {
                        message: `Uploaded file: ${filename} (${(fileBuffer.length / 1024).toFixed(1)} KB, ${mimeType})`,
                        filename,
                        file_size: fileBuffer.length,
                        content_type: mimeType,
                        asset_id: result.asset_id,
                        s3_key: result.s3_key,
                    },
                    content_hash: contentHash,
                    idempotency_key: `${sessId}_file_upload_${contentHash}`,
                    metadata: { processed: false },
                    timestamp: new Date(),
                });
            } catch (memErr) {
                // Non-fatal: upload succeeded even if episodic event fails
                console.error('⚠️ Failed to store file_upload episodic event:', memErr);
            }

            return c.json({
                success: true,
                data: result
            });
        } catch (error) {
            console.error('❌ Direct upload failed:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Direct upload failed'
            }, 500);
        }
    });

    /**
     * POST /migrate-from-mongodb - Migrate existing assets from MongoDB to S3
     */
    router.post('/migrate-from-mongodb', async (c) => {
        try {
            const body = await c.req.json();
            const { collection_name = 'assets', limit = 100, dry_run = true } = body;
            
            // This would implement migration logic
            return c.json({
                success: false,
                error: 'Asset migration endpoint not yet implemented - will migrate binary data from MongoDB to S3'
            }, 501);
        } catch (error) {
            console.error('❌ Asset migration failed:', error);
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Asset migration failed'
            }, 500);
        }
    });

    /**
     * GET /health - Asset service health check
     */
    router.get('/health', async (c) => {
        try {
            // Test S3 connectivity by checking if we can generate a signed URL
            const test_result = await s3_asset_service.get_upload_url(
                'health-check.txt',
                'text/plain',
                { user_id: 'health-check' }
            );
            
            const health_status = {
                status: 'healthy',
                s3_connectivity: true,
                bucket_configured: !!process.env.S3_BUCKET_NAME,
                cdn_enabled: !!process.env.CDN_BASE_URL,
                credentials_configured: !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY),
                timestamp: new Date().toISOString()
            };
            
            return c.json({
                success: true,
                data: health_status
            });
        } catch (error) {
            console.error('❌ Asset service health check failed:', error);
            
            const health_status = {
                status: 'unhealthy',
                s3_connectivity: false,
                bucket_configured: !!process.env.S3_BUCKET_NAME,
                cdn_enabled: !!process.env.CDN_BASE_URL,
                credentials_configured: !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY),
                error: error instanceof Error ? error.message : 'Unknown error',
                timestamp: new Date().toISOString()
            };
            
            return c.json({
                success: false,
                data: health_status
            }, 503);
        }
    });

    return router;
}