const productionHostname = "edgeever-mczergou.pages.dev";

export default {
  fetch(request, env) {
    if (new URL(request.url).hostname !== productionHostname) {
      return new Response("Not found", { status: 404 });
    }

    if (!env.EDGE_EVER) {
      return new Response("EdgeEver is unavailable", { status: 503 });
    }

    return env.EDGE_EVER.fetch(request);
  },
};
