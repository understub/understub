// A one-page shop, standing in for your own web app.
import http from 'node:http';

const { FAILSTAGE_URL = 'http://localhost:8787', FAILSTAGE_KEY = '' } = process.env;
// Shows a button while something is mocked. Left out of outage tests, which compare how pages look.
const widget = process.env.FAILSTAGE_RUN ? '' : '<script src="http://localhost:4010/__understub/widget.js"></script>';
const page = `<!doctype html><html lang="en"><title>Shop</title>
${widget}
<script src="${FAILSTAGE_URL}/sdk.js" data-key="${FAILSTAGE_KEY}"></script>
<main><h1 id="name">Loading…</h1><p id="price"></p><p id="badge"></p>
<p>Made to last, and repaired for free for as long as you own it. Choose standard delivery in two to four days, or collect it from a shop near you.</p>
<p>Not right for you? Send it back within 30 days and we refund you in full, including the postage. Questions are answered every day between 8 and 20.</p>
<h2>Reviews</h2><ul id="reviews"></ul></main>
<script type="module">
const api = 'http://localhost:4010/shop' + location.pathname;
const get = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
};
const show = (id, text) => { document.getElementById(id).textContent = text; };
get(api).then((p) => { show('name', p.name); show('price', '$' + p.price.toFixed(2)); show('badge', p.badge ?? ''); },
  () => show('name', 'This product is unavailable right now'));
get(api + '/reviews').then((all) => {
  document.getElementById('reviews').replaceChildren(...all.map((r) => Object.assign(document.createElement('li'), { textContent: r.summary })));
}, () => show('reviews', 'Reviews are unavailable right now'));
</script></html>`;

http.createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page))
  .listen(4020, 'localhost', () => console.log('shop on http://localhost:4020'));
