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
  if (!context.env.API) {
    return new Response(
      JSON.stringify({ error: "Service binding API is not configured" }),
      {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      }
    );
  }
  return context.env.API.fetch(context.request);
}
