/**
 * F2.11: asset-routes service — handler logic extracted out of
 * `routes/asset-routes.ts`.
 *
 * `routes/asset-routes.ts` is now a thin Hono adapter: it parses the request
 * body, calls the function below and returns the `{ status, body }` envelope
 * unchanged.
 *
 * Endpoint → service function mapping:
 *
 *   POST /upload-url → createAssetUploadUrl(body)
 */
import { s3_asset_service } from '../../kernel/storage/s3-asset-service.js';
import { getCaller } from '../../kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../memory/memory-scope-service.js';

/** Explicit allowlist of content types accepted for direct uploads. */
export const ALLOWED_ASSET_UPLOAD_CONTENT_TYPES: readonly string[] = [
    'application/pdf',
    'application/json',
    'application/zip',
    'text/plain',
    'text/csv',
    'text/markdown',
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'audio/mpeg',
    'audio/wav',
    'video/mp4',
];

export const MAX_ASSET_LIFECYCLE_DAYS = 365;

/** Result envelope returned by the service function (status + response body). */
export interface AssetRouteResult<T = any> {
    status: number;
    body: T;
}

export interface AssetUploadUrlBody {
    filename?: string;
    content_type?: string;
    session_id?: string;
    tags?: unknown;
    lifecycle_days?: unknown;
}

/**
 * POST /upload-url - Get signed URL for direct browser upload
 */
export async function createAssetUploadUrl(body: AssetUploadUrlBody): Promise<AssetRouteResult> {
    try {
        const { filename, content_type, session_id, tags, lifecycle_days } = body ?? {};

        if (!filename || !content_type) {
            return {
                status: 400,
                body: {
                    success: false,
                    error: 'filename and content_type are required'
                }
            };
        }

        if (typeof content_type !== 'string') {
            return {
                status: 400,
                body: {
                    success: false,
                    error: 'Unsupported content_type'
                }
            };
        }
        const normalizedContentType = content_type.trim().toLowerCase();
        if (!ALLOWED_ASSET_UPLOAD_CONTENT_TYPES.includes(normalizedContentType)) {
            return {
                status: 400,
                body: {
                    success: false,
                    error: 'Unsupported content_type'
                }
            };
        }

        let boundedLifecycleDays: number | undefined;
        if (lifecycle_days !== undefined && lifecycle_days !== null) {
            if (typeof lifecycle_days !== 'number' || !Number.isFinite(lifecycle_days) || lifecycle_days <= 0) {
                return {
                    status: 400,
                    body: {
                        success: false,
                        error: 'lifecycle_days must be a positive number'
                    }
                };
            }
            boundedLifecycleDays = Math.min(
                Math.max(Math.floor(lifecycle_days), 1),
                MAX_ASSET_LIFECYCLE_DAYS,
            );
        }

        // Owner is bound to the authenticated caller — never client input.
        const caller = getCaller();
        const ownerUserId = caller?.user_id || DEFAULT_USER_ID;

        const upload_data = await s3_asset_service.get_upload_url(
            filename,
            normalizedContentType,
            {
                user_id: ownerUserId,
                session_id,
                tags: Array.isArray(tags) && tags.every((t) => typeof t === 'string')
                    ? (tags as string[])
                    : undefined,
                lifecycle_days: boundedLifecycleDays
            }
        );

        return {
            status: 200,
            body: {
                success: true,
                data: upload_data
            }
        };
    } catch (error) {
        console.error('❌ Failed to generate upload URL:', error);
        return {
            status: 500,
            body: {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to generate upload URL'
            }
        };
    }
}
