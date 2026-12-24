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
import { DEFAULT_USER_ID } from '../memory/memory-scope-service.js';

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

        const upload_data = await s3_asset_service.get_upload_url(
            filename,
            content_type,
            {
                user_id: DEFAULT_USER_ID,
                session_id,
                tags: tags as string[] | undefined,
                lifecycle_days: lifecycle_days as number | undefined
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
