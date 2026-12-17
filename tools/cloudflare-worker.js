/**
 * Optional Cloudflare Worker CORS Relay for FlightWall Web
 * --------------------------------------------------------
 * FlightWall Web works out-of-the-box on GitHub Pages with zero backend setup.
 * If you ever want your own dedicated, zero-latency private relay for opendata.adsb.fi
 * and api.adsb.lol:
 *   1. Create a free Worker at https://dash.cloudflare.com -> Workers & Pages
 *   2. Paste this file and click Deploy
 *   3. Paste your `https://<worker-name>.<subdomain>.workers.dev` URL into FlightWall SETUP
 */
const ALLOWED_HOSTS = new Set([
  'opendata.adsb.fi',
  'api.adsb.lol',
  'airport-data.com'
]);

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    const reqUrl = new URL(request.url);
    const target = reqUrl.searchParams.get('url');
    if (!target) {
      return new Response(JSON.stringify({ ok: true, service: 'FlightWall ADS-B Relay' }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      return new Response('Invalid target URL', { status: 400 });
    }

    if (!ALLOWED_HOSTS.has(parsed.hostname)) {
      return new Response('Host not allowed', { status: 403 });
    }

    const upstream = await fetch(parsed.toString(), {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'FlightWall-Web-Relay/1.0 (+https://asheets1.github.io/flightwall/)'
      }
    });

    const headers = new Headers(upstream.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cache-Control', 'public, max-age=3');

    return new Response(upstream.body, {
      status: upstream.status,
      headers
    });
  }
};
