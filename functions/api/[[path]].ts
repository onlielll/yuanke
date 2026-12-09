interface ServiceBinding {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

interface PagesEnv {
  API?: ServiceBinding;
}

interface PagesContext {
  request: Request;
  env: PagesEnv;
}

export async function onRequest(context: PagesContext): Promise<Response> {
  try {
    if (context.env.API) return await context.env.API.fetch(context.request);
  } catch {
    // A binding can also be temporarily unavailable during deployment.
  }
  return Response.json({ error: "服务暂时不可用，请稍后再试。" }, {
    status: 503, headers: { "Cache-Control": "no-store" },
  });
}
