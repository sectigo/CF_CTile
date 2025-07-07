/* CF_CTile - Caching proxy for RFC6962 CT Logs (/ct/v1/get-entries and /ct/v1/get-sth), implemented as a Cloudflare Snippet.
 * Written by Rob Stradling.
 * Copyright (C) 2025 Sectigo Limited.
 */

const SNIPPET_NAME = "CF-CTile";
const TILE_SIZE = 256;

export default {
  async fetch(request) {
    // *** Handle non-GET requests ***
    if (request.method !== "GET") {
      return await fetch(request);
    }

    const url = new URL(request.url);

    // *** Handle get-sth requests ***
    if (url.pathname.endsWith("/ct/v1/get-sth")) {
      // Fetch /ct/v1/get-sth, either from Cloudflare's cache or from the origin log server.
      const getsthRequest = new Request(url.origin + url.pathname, { headers: { "User-Agent": SNIPPET_NAME } } );
      return await fetch(getsthRequest, { cf: {
        cacheEverything: true,
        cacheTtlByStatus: { "100-199": 0, "200-299": 60, "300-599": 0 },  // Cache get-sth responses (HTTP 2xx only) for 60s.
      }});

    // *** Handle get-entries requests ***
    } else if (url.pathname.endsWith("/ct/v1/get-entries")) {
      // Parse and validate the 'start' and 'end' request parameters.
      const start = parseInt(url.searchParams.get("start"));
      let end = parseInt(url.searchParams.get("end"));
      if (Number.isNaN(start) || Number.isNaN(end) || (end < start) || (start < 0)) {
        return new Response("Bad range on get-entries request: start (" + start + ") and end (" + end + ") is not a valid range.\n", {
          status: 400,
        });
      }

      // Determine which "tile" is needed for (at least the first of) the requested entries.
      const tileStart = start - (start % TILE_SIZE), tileEnd = tileStart + TILE_SIZE - 1;
      if (end > tileEnd) {
        end = tileEnd;
      }

      // Fetch the tile, either from Cloudflare's cache or from the origin log server.
      // Origin caching headers must be set appropriately (e.g., CTFE sets max-age=86400 for full tiles, and max-age=60 for partial tiles).
      const tileRequest = new Request(url.origin + url.pathname + "?start=" + tileStart.toString() + "&end=" + tileEnd.toString(), {
        headers: { "User-Agent": SNIPPET_NAME },
      });
      let tileResponse = await fetch(tileRequest, { cf: {
        cacheEverything: true,
        cacheTtlByStatus: { "100-199": 0, "300-599": 0 },  // Only cache HTTP 2xx responses, using the TTL defined by the origin.
      }});
      if (!tileResponse.ok) {
        return new Response("Error response on get-entries request to origin.\n", {
          status: tileResponse.status,
          headers: { "Cache-Control": "no-cache, max-age=0" },
        });
      }

      // Parse the (full or partial) tile's entries, and generate a response containing the first zero or more of the requested entries.
      const jsonData = await tileResponse.json();
      const response = Response.json( { "entries": jsonData.entries.slice(start - tileStart, end - tileStart + 1) } );

      // Record cached tile metadata in a response header.
      let tileDetails = "size=" + jsonData.entries.length.toString() + ",start=" + tileStart.toString();
      const cacheStatus = tileResponse.headers.get("CF-Cache-Status"), tileAge = tileResponse.headers.get("Age");
      if (cacheStatus != null) {
        tileDetails = "cache=" + cacheStatus.toLowerCase() + "," + tileDetails;
      }
      if (tileAge != null) {
        tileDetails = "age=" + tileAge + "," + tileDetails;
      }
      response.headers.set(SNIPPET_NAME, tileDetails);

      // Return the generated response.
      return response;

    // *** Handle all other requests ***
    } else {
      return await fetch(request);  // Use the original request (for all other requests).
    }
  },
};
