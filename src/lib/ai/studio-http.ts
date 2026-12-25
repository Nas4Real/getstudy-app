import { serverSupabase } from '@/lib/supabase/server';
import {
  captureServerError,
  emitServerMetric,
  statusClassOf,
} from '@/lib/observability-server';
import {
  handleAdminStudioApi,
  type AdminStudioAction,
  type StudioRpcClient,
} from './studio-api';

export async function adminStudioRequest(
  request: Request,
  action: AdminStudioAction,
): Promise<Response> {
  const startedAt = performance.now();
  const routeTemplate = `/api/admin/ai/${action.kind}`;
  try {
    const response = await handleAdminStudioApi(
      request,
      action,
      async (signal) => (await serverSupabase(signal)) as unknown as StudioRpcClient,
      (err) => {
        captureServerError(err, {
          scope: 'ai.studio',
          routeTemplate,
          errorCode: 'studio_route_exception',
        });
      },
    );
    const status = response.status;
    const outcome =
      status < 400
        ? 'ok'
        : status === 401 || status === 403 || status === 404 || status === 429
          ? 'denied'
          : status >= 500
            ? 'error'
            : 'invalid';
    emitServerMetric('ai.studio.requests', 1, {
      scope: 'ai.studio',
      route: routeTemplate,
      status_class: statusClassOf(status),
      outcome,
    });
    emitServerMetric('ai.studio.duration_ms', Math.max(0, performance.now() - startedAt), {
      scope: 'ai.studio',
      route: routeTemplate,
      outcome,
    });
    return response;
  } catch (err) {
    emitServerMetric('ai.studio.requests', 1, {
      scope: 'ai.studio',
      route: routeTemplate,
      status_class: '5xx',
      outcome: 'error',
    });
    captureServerError(err, {
      scope: 'ai.studio',
      routeTemplate,
      errorCode: 'studio_route_exception',
    });
    throw err;
  }
}
