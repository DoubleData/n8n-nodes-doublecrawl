// Runs against the built node: `npm test` builds first.
const { test } = require('node:test');
const assert = require('node:assert');
const { DoubleCrawl } = require('../dist/nodes/DoubleCrawl/DoubleCrawl.node.js');

// `params` is one item's parameters, or an array of them (one item each). `response` is the answer, or a
// function (req, call) that returns or throws one.
function ctx(params, response, { continueOnFail = false, type = 'CUSTOM.doubleCrawl' } = {}) {
	const calls = [];
	const perItem = Array.isArray(params) ? params : [params];
	return {
		calls,
		getInputData: () => perItem.map(() => ({ json: {} })),
		getNodeParameter: (name, i, fallback) => (name in perItem[i] ? perItem[i][name] : fallback),
		getNode: () => ({ name: 'DoubleCrawl', type, typeVersion: 1, parameters: {} }),
		continueOnFail: () => continueOnFail,
		helpers: {
			async httpRequestWithAuthentication(cred, req) {
				calls.push({ cred, req });
				return typeof response === 'function' ? response(req, calls.length - 1) : response;
			},
		},
	};
}

const GET = { url: 'https://example.com/', method: 'GET', options: {} };
const router = (statusCode, body, extra = {}) => ({
	statusCode,
	body,
	headers: { 'x-dd-answered-by': 'double-router', 'x-dd-request-id': 'r1', ...extra },
});

const target = (statusCode, body, extra = {}) => ({
	statusCode,
	body,
	headers: {
		'x-dd-answered-by': 'target',
		'x-dd-target-outcome': statusCode === 200 ? 'delivered' : 'refused',
		'x-dd-request-id': 'req123',
		...extra,
	},
});

test('builds the router request and maps a delivered page', async () => {
	const c = ctx(
		{
			url: 'https://example.com/',
			method: 'POST',
			options: {
				body: 'a=1',
				sessionId: 's1',
				headers: { header: [{ name: 'Accept', value: 'text/html' }] },
			},
		},
		target(200, '<html>hi</html>'),
	);
	const [[out]] = await new DoubleCrawl().execute.call(c);
	const { cred, req } = c.calls[0];
	assert.equal(cred, 'doubleCrawlApi');
	assert.equal(req.url, 'https://api.doublecrawl.com/request');
	assert.equal(req.timeout, 95000);
	assert.equal(req.headers['X-DD-Session-Id'], 's1');
	assert.deepEqual(JSON.parse(req.body), {
		url: 'https://example.com/',
		method: 'POST',
		headers: { Accept: ['text/html'] },
		body: Buffer.from('a=1').toString('base64'),
	});
	assert.deepEqual(out.json, { status: 200, outcome: 'delivered', requestId: 'req123', body: '<html>hi</html>' });
});

test('target non-2xx is data, body capped at 50000 by default', async () => {
	const c = ctx({ url: 'https://example.com/', method: 'GET', options: {} }, target(403, 'x'.repeat(60000)));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(out.json.status, 403);
	assert.equal(out.json.outcome, 'refused');
	assert.equal(out.json.body.length, 50000);
	assert.equal(out.json.truncated, true);
	assert.equal(out.json.headers, undefined);
});

test('router 401 throws a clear NodeApiError', async () => {
	const c = ctx(
		{ url: 'https://example.com/', method: 'GET', options: {} },
		{
			statusCode: 401,
			body: '{"code":"unauthorized","error":"unknown API key","requestId":"r1"}',
			headers: { 'x-dd-answered-by': 'double-router', 'x-dd-request-id': 'r1' },
		},
	);
	await assert.rejects(new DoubleCrawl().execute.call(c), (e) => {
		assert.equal(e.name, 'NodeApiError');
		assert.match(e.message, /401 unauthorized/);
		return true;
	});
});

test('continueOnFail returns the error as an item', async () => {
	const c = ctx(
		{ url: 'https://example.com/', method: 'GET', options: {} },
		{ statusCode: 402, body: '{"code":"credits_exhausted","error":"no credits"}', headers: { 'x-dd-answered-by': 'double-router' } },
		{ continueOnFail: true },
	);
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.match(out.json.error, /402 credits_exhausted/);
});

test('tool mode returns router errors as items with a hint', async () => {
	const c = ctx(GET, router(401, '{"code":"unauthorized","error":"unknown API key"}'), {
		type: '@doublecrawl/n8n-nodes-doublecrawl.doubleCrawlTool',
	});
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.match(out.json.error, /401 unauthorized/);
	assert.match(out.json.hint, /API key/);
});

test('402 hint mentions top-up and passes Retry-After', async () => {
	const c = ctx(GET, router(402, '{"code":"key_limit_reached","error":"cap"}', { 'retry-after': '3600' }), {
		continueOnFail: true,
	});
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.match(out.json.error, /402 key_limit_reached/);
	assert.match(out.json.hint, /Top up at app\.doublecrawl\.com.*Retry-After: 3600/);
});

test('router 502 target_unreached is an outcome, not an error', async () => {
	const c = ctx(GET, router(502, '{"code":"target_unreached","error":"no route reached the site"}'));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.deepEqual(out.json, { status: 502, outcome: 'unreached', code: 'target_unreached', requestId: 'r1', body: '' });
});

test('non-object JSON from the router still gives a readable error', async () => {
	const c = ctx(GET, router(500, 'null'), { continueOnFail: true });
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.match(out.json.error, /500 unknown_error: null/);
});

// --- Options: parallel requests, retry, request ID, redirects, timeout ---

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const netError = (code, message = code) => Object.assign(new Error(message), { code });
const urlOf = (req) => JSON.parse(req.body).url;

test('parallel: output keeps input order and pairedItem with mixed latencies', async () => {
	const delays = [30, 5, 20, 1, 15, 2, 10];
	const items = delays.map((d) => ({ ...GET, url: `https://example.com/${d}`, options: { parallelRequests: 3 } }));
	const c = ctx(items, async (req) => {
		await wait(Number(urlOf(req).split('/').pop()));
		return target(200, urlOf(req));
	});
	const [out] = await new DoubleCrawl().execute.call(c);
	assert.deepEqual(out.map((o) => o.json.body), items.map((it) => it.url));
	assert.deepEqual(out.map((o) => o.pairedItem.item), delays.map((_, i) => i));
});

test('parallel: never more than N calls in flight, item 0 sets N', async () => {
	let inFlight = 0;
	let peak = 0;
	const items = Array.from({ length: 12 }, (_, i) => ({ ...GET, options: { parallelRequests: i === 0 ? 4 : 50 } }));
	const c = ctx(items, async () => {
		peak = Math.max(peak, ++inFlight);
		await wait(5);
		inFlight--;
		return target(200, 'ok');
	});
	const [out] = await new DoubleCrawl().execute.call(c);
	assert.equal(out.length, 12);
	assert.equal(peak, 4);
});

test('parallel: continueOnFail keeps a per-item error in place', async () => {
	const items = [0, 1, 2].map((i) => ({ ...GET, url: `https://example.com/${i}`, options: { retry: false } }));
	const c = ctx(
		items,
		(req) => (urlOf(req).endsWith('/1') ? router(401, '{"code":"unauthorized","error":"unknown API key"}') : target(200, 'ok')),
		{ continueOnFail: true },
	);
	const [out] = await new DoubleCrawl().execute.call(c);
	assert.equal(out[0].json.body, 'ok');
	assert.match(out[1].json.error, /401 unauthorized/);
	assert.equal(out[1].pairedItem.item, 1);
	assert.equal(out[2].json.body, 'ok');
});

test('retry: ECONNREFUSED is retried for POST after about 1 s, with id .r1', async () => {
	const c = ctx({ ...GET, method: 'POST', options: { requestId: 'abc' } }, (_req, n) => {
		if (n === 0) throw netError('ECONNREFUSED', 'connect ECONNREFUSED 1.2.3.4:443');
		return target(200, 'ok');
	});
	const t0 = Date.now();
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.ok(Date.now() - t0 >= 750);
	assert.equal(out.json.body, 'ok');
	assert.deepEqual(c.calls.map((x) => x.req.headers['X-DD-Request-Id']), ['abc', 'abc.r1']);
});

test('retry: a wrapped cause code is found (n8n wraps axios errors)', async () => {
	const c = ctx({ ...GET, method: 'POST', options: {} }, (_req, n) => {
		if (n === 0) throw new Error('wrapped', { cause: netError('ENOTFOUND') });
		return target(200, 'ok');
	});
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
});

test('retry: ECONNRESET is not retried for POST', async () => {
	const c = ctx({ ...GET, method: 'POST', options: {} }, () => {
		throw netError('ECONNRESET', 'socket hang up');
	}, { continueOnFail: true });
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	assert.ok(out.json.error);
});

test('retry: ECONNRESET is retried once for GET', async () => {
	const c = ctx(GET, (_req, n) => {
		if (n === 0) throw netError('ECONNRESET', 'socket hang up');
		return target(200, 'ok');
	});
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
	assert.equal(out.json.body, 'ok');
	assert.match(c.calls[1].req.headers['X-DD-Request-Id'], /^[0-9a-f]{32}\.r1$/);
});

test('retry: at most one retry', async () => {
	const c = ctx(GET, () => {
		throw netError('ECONNREFUSED');
	}, { continueOnFail: true });
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
});

test('retry: 502 with X-DD-Retry-After-Ms 0 is retried immediately, also for POST', async () => {
	const c = ctx({ ...GET, method: 'POST', options: {} }, (_req, n) =>
		n === 0
			? router(502, '{"code":"target_unreached","error":"x"}', { 'x-dd-retry-after-ms': '0' })
			: target(200, 'ok'),
	);
	const t0 = Date.now();
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.ok(Date.now() - t0 < 500);
	assert.equal(c.calls.length, 2);
	assert.equal(out.json.body, 'ok');
});

test('retry: 502 target_unreached without retry-now is an outcome, not retried', async () => {
	const c = ctx(GET, router(502, '{"code":"target_unreached","error":"x"}', { 'x-dd-retry-after-ms': '30000' }));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	assert.equal(out.json.outcome, 'unreached');
});

test('retry: router 500 retried for GET honouring X-DD-Retry-After-Ms, not for POST', async () => {
	const fail = router(500, '{"code":"internal_error","error":"x"}', { 'x-dd-retry-after-ms': '10' });
	const get = ctx(GET, (_req, n) => (n === 0 ? fail : target(200, 'ok')));
	await new DoubleCrawl().execute.call(get);
	assert.equal(get.calls.length, 2);
	const post = ctx({ ...GET, method: 'POST', options: {} }, fail, { continueOnFail: true });
	await new DoubleCrawl().execute.call(post);
	assert.equal(post.calls.length, 1);
});

test('retry: false disables retries', async () => {
	const c = ctx({ ...GET, options: { retry: false } }, () => {
		throw netError('ECONNREFUSED');
	}, { continueOnFail: true });
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	const r = ctx({ ...GET, options: { retry: false } }, router(502, '{"code":"target_unreached"}', { 'x-dd-retry-after-ms': '0' }));
	await new DoubleCrawl().execute.call(r);
	assert.equal(r.calls.length, 1);
});

test('follow redirects off sends redirect manual; final URL and redirects are output', async () => {
	const c = ctx(
		{ ...GET, options: { followRedirects: false } },
		target(301, '', { 'x-dd-final-url': 'https://example.com/', 'x-dd-redirects': '0' }),
	);
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(JSON.parse(c.calls[0].req.body).redirect, 'manual');
	assert.equal(out.json.finalUrl, 'https://example.com/');
	assert.equal(out.json.redirects, 0);
	const d = ctx(GET, target(200, 'ok'));
	await new DoubleCrawl().execute.call(d);
	assert.equal(JSON.parse(d.calls[0].req.body).redirect, undefined);
});

test('request id: sent as given, invalid ones rejected, generated by default', async () => {
	const ok = ctx({ ...GET, options: { requestId: 'my.id_1-x' } }, target(200, 'ok'));
	await new DoubleCrawl().execute.call(ok);
	assert.equal(ok.calls[0].req.headers['X-DD-Request-Id'], 'my.id_1-x');
	for (const bad of ['has space', 'x'.repeat(129), 'a/b']) {
		const c = ctx({ ...GET, options: { requestId: bad } }, target(200, 'ok'));
		await assert.rejects(new DoubleCrawl().execute.call(c), /Request ID must be/);
		assert.equal(c.calls.length, 0);
	}
	const gen = ctx(GET, target(200, 'ok'));
	await new DoubleCrawl().execute.call(gen);
	assert.match(gen.calls[0].req.headers['X-DD-Request-Id'], /^[0-9a-f]{32}$/);
});

test('timeout option is passed through in ms', async () => {
	const c = ctx({ ...GET, options: { timeout: 120 } }, target(200, 'ok'));
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls[0].req.timeout, 120000);
});
