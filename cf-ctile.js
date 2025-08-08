/* CF_CTile - Caching proxy for RFC6962 CT Logs (/ct/v1/get-entries and /ct/v1/get-sth), implemented as a Cloudflare Snippet.
 * Written by Rob Stradling.
 * Copyright (C) 2025 Sectigo Limited.
 */

const SNIPPET_NAME = "CF_CTile";
const TILE_SIZE = 256;
const ZONE_ID = "THE_ZONE_ID";  // Replace with your Cloudflare Zone ID.
const API_TOKEN = "THE_API_TOKEN";  // Replace with your Cloudflare API Token (with "Cache Purge" permissions for the Zone).

export default {
  async fetch(request) {
    try {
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
        const cacheTag = url.hostname + "_" + tileStart.toString();
        let tileResponse = await fetch(tileRequest, { cf: {
          cacheEverything: true,
          cacheTags: [ cacheTag ],
          cacheTtlByStatus: { "100-199": 0, "300-599": 0 },  // Only cache HTTP 2xx responses, using the TTL defined by the origin.
        }});
        if (!tileResponse.ok) {
          return new Response("Error response on get-entries request to origin.\n", {
            status: tileResponse.status,
            headers: { "Cache-Control": "no-cache, max-age=0" },
          });
        }

        // Parse the (full or partial) tile's entries, and generate a response containing the first zero or more of the requested entries.
        // In case of JSON parsing error (malformed or truncated response from origin?), purge the tile from the cache and return an error response.
        let jsonData, response;
        try {
          jsonData = await tileResponse.json();
          response = Response.json( { "entries": jsonData.entries.slice(start - tileStart, end - tileStart + 1) } );
        } catch (e) {
          return purgeByCacheTag(cacheTag);
        }

        // Determine the age of the tile and its cache status.
        const lastModified = tileResponse.headers.get("Last-Modified"), cacheStatus = tileResponse.headers.get("CF-Cache-Status") ?? "";
        let ageInSeconds = 0;
        if (lastModified != null) {  // The "Age" header is more likely to be absent.
          ageInSeconds = parseInt((Date.now() - Date.parse(lastModified)) / 1000);
        }

        // Output the tile's cache status, so that the Cache Performance data in the Cloudflare dashboard is meaningful.
        if (cacheStatus != "") {
          response.headers.set("CF-Cache-Status", cacheStatus);
        }

        // --- Workaround for rare caching misbehaviour (Cloudflare bug?) ---
        // If the tile is partial and has been cached for too long, purge it from the cache and return an error response.
        if ((jsonData.entries.length !== TILE_SIZE) && (cacheStatus === "HIT") && (ageInSeconds > 120)) {
          return purgeByCacheTag(cacheTag);
        }
        // --- End of workaround ---

        // Record cached tile metadata in a response header.
        response.headers.set(SNIPPET_NAME, "age=" + ageInSeconds.toString() + ",size=" + jsonData.entries.length.toString() + ",start=" + tileStart.toString());

        // Return the generated response.
        return response;

      // *** Handle all other requests ***
      } else {
        return await fetch(request);  // Use the original request (for all other requests).
      }

    } catch (e) {
      return new Response("Exception thrown:\n" + e.message + "\n", {
        status: 500,
        headers: { "Cache-Control": "no-cache, max-age=0" },
      });
    }
  },
};

async function purgeByCacheTag(cacheTag) {
  const purgeRequest = new Request("https://api.cloudflare.com/client/v4/zones/" + ZONE_ID + "/purge_cache", {
    method: "POST",
    headers: { "Authorization": "Bearer " + API_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ "tags": [ cacheTag ] }),
  });
  const purgeResponse = await fetch(purgeRequest);
  if (purgeResponse.ok) {
    return new Response("Purged unexpectedly stale partial tile.\n", {
      status: 409,
      headers: { "Cache-Control": "no-cache, max-age=0" },
    });
  } else {
    return purgeResponse;
  }
}
