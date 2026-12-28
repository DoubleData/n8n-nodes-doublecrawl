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
	assert.ok(req.timeout > 94900 && req.timeout <= 95000, `timeout ${req.timeout}`);
	assert.equal(req.headers['X-DD-Session-Id'], 's1');
	assert.deepEqual(JSON.parse(req.body), {
		url: 'https://example.com/',
		method: 'POST',
		headers: { Accept: ['text/html'] },
		body: Buffer.from('a=1').toString('base64'),
	});
	assert.deepEqual(out.json, { status: 200, outcome: 'delivered', requestId: 'req123', body: '<html>hi</html>' });
});

test('Markdown: asked for only when chosen, and the item says what the body is', async () => {
	const run = async (options, headers) => {
		const c = ctx({ ...GET, options }, target(200, 'x', headers));
		const [[out]] = await new DoubleCrawl().execute.call(c);
		return [JSON.parse(c.calls[0].req.body), out.json];
	};
	const plain = { url: 'https://example.com/', method: 'GET' };
	let [sent, json] = await run({ format: 'markdown', content: 'main' }, { 'x-dd-format': 'markdown' });
	assert.deepEqual(sent, { ...plain, format: 'markdown', content: 'main' });
	assert.equal(json.format, 'markdown');
	assert.equal('formatReason' in json, false);
	[sent, json] = await run(
		{ format: 'markdown' },
		{ 'x-dd-format': 'raw', 'x-dd-format-reason': 'not_html' },
	);
	assert.deepEqual(sent, { ...plain, format: 'markdown' });
	assert.equal(json.format, 'raw');
	assert.equal(json.formatReason, 'not_html');
	// `main` without Markdown would be a 400: it is not sent.
	[sent, json] = await run({ content: 'main' });
	assert.deepEqual(sent, plain);
	assert.equal('format' in json, false);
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

// POST: a router 500 on GET is retried (covered below); this test is about the error text only.
test('non-object JSON from the router still gives a readable error', async () => {
	const c = ctx({ ...GET, method: 'POST' }, router(500, 'null'), { continueOnFail: true });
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
	assert.equal(out.json.requestId, 'req123');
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
	assert.match(c.calls[1].req.headers['X-DD-Request-Id'], /^[0-9a-f]{32}\.r1$/);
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
	assert.ok(c.calls[0].req.timeout > 119900 && c.calls[0].req.timeout <= 120000);
	const nan = ctx({ ...GET, options: { timeout: 'x' } }, target(200, 'ok'));
	await new DoubleCrawl().execute.call(nan);
	assert.ok(nan.calls[0].req.timeout > 94900 && nan.calls[0].req.timeout <= 95000);
});

const { NodeApiError } = require('n8n-workflow');
const NODE = { name: 'DoubleCrawl', type: 'CUSTOM.doubleCrawl', typeVersion: 1, parameters: {} };
const axiosError = (code) =>
	Object.assign(new Error(`connect ${code} 1.2.3.4:443`), { name: 'AxiosError', code, isAxiosError: true });

test('retry: a real NodeApiError wrapping an AxiosError (code on the cause) is retried', async () => {
	const c = ctx({ ...GET, method: 'POST', options: { requestId: 'abc' } }, (_req, n) => {
		if (n === 0) throw new NodeApiError(NODE, axiosError('ECONNREFUSED'));
		return { statusCode: 200, body: 'ok', headers: { 'x-dd-answered-by': 'target' } };
	});
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
	assert.equal(out.json.requestId, 'abc.r1', 'without x-dd-request-id the id sent last is output');
});

test('retry: ECONNABORTED (our own timeout) is not retried', async () => {
	const c = ctx(GET, () => {
		throw new NodeApiError(NODE, axiosError('ECONNABORTED'));
	}, { continueOnFail: true });
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
});

test('retry: 502 invalid_target_answer with retry-after 0 is not re-sent', async () => {
	const c = ctx(GET, router(502, '{"code":"invalid_target_answer","error":"x"}', { 'x-dd-retry-after-ms': '0' }));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	assert.equal(out.json.code, 'invalid_target_answer');
});

test('retry: proxy 5xx without X-DD-Answered-By is retried for GET', async () => {
	const proxy = { statusCode: 503, body: 'Service Unavailable', headers: { 'x-dd-retry-after-ms': '5' } };
	const c = ctx(GET, (_req, n) => (n === 0 ? proxy : target(200, 'ok')));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
	assert.equal(out.json.body, 'ok');
});

test('retry: an answer under a rotated session is never re-sent', async () => {
	const c = ctx(
		GET,
		router(500, '{"code":"internal_error"}', { 'x-dd-retry-after-ms': '0', 'x-dd-session-state': 'rotated' }),
		{ continueOnFail: true },
	);
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
});

test('retry: one deadline for both attempts', async () => {
	// Timeout 90 s leaves under 90 s after the wait: no retry.
	const tight = ctx({ ...GET, options: { timeout: 90 } }, () => {
		throw netError('ECONNREFUSED');
	}, { continueOnFail: true });
	await new DoubleCrawl().execute.call(tight);
	assert.equal(tight.calls.length, 1);
	// Timeout 120 s: the retry gets only what is left.
	const roomy = ctx({ ...GET, options: { timeout: 120 } }, (_req, n) => {
		if (n === 0) throw netError('ECONNREFUSED');
		return target(200, 'ok');
	});
	await new DoubleCrawl().execute.call(roomy);
	assert.equal(roomy.calls.length, 2);
	assert.ok(roomy.calls[1].req.timeout <= 120000 - 750);
});

test('pool: after an error no new item starts, in-flight items settle, then it throws', async () => {
	let settled = false;
	const items = Array.from({ length: 6 }, (_, i) => ({ ...GET, url: `https://example.com/${i}`, options: { parallelRequests: 2 } }));
	const c = ctx(items, async (req) => {
		if (urlOf(req).endsWith('/1')) return router(401, '{"code":"unauthorized","error":"unknown API key"}');
		await wait(30);
		settled = true;
		return target(200, 'ok');
	});
	await assert.rejects(new DoubleCrawl().execute.call(c), (e) => {
		assert.match(e.message, /401 unauthorized/);
		assert.equal(settled, true);
		return true;
	});
	assert.equal(c.calls.length, 2);
});

test('request id: a fixed ID with several items gets .<itemIndex>', async () => {
	const items = [0, 1].map(() => ({ ...GET, options: { requestId: 'job' } }));
	const c = ctx(items, target(200, 'ok', { 'x-dd-redirects': 'abc' }));
	const [out] = await new DoubleCrawl().execute.call(c);
	assert.deepEqual(c.calls.map((x) => x.req.headers['X-DD-Request-Id']).sort(), ['job.0', 'job.1']);
	assert.equal('redirects' in out[0].json, false, 'a non-numeric X-DD-Redirects is left out');
});

test('request id: IDs that already differ per item are sent unchanged', async () => {
	const items = ['a1', 'a2'].map((id) => ({ ...GET, options: { requestId: id } }));
	const c = ctx(items, target(200, 'ok'));
	await new DoubleCrawl().execute.call(c);
	assert.deepEqual(c.calls.map((x) => x.req.headers['X-DD-Request-Id']).sort(), ['a1', 'a2']);
});

// --- 429 concurrency_limit_reached (too many requests at once) ---

test('429 concurrency_limit_reached hint names requests at once and passes Retry-After', async () => {
	const c = ctx({ ...GET, options: { retry: false } }, router(429, '{"code":"concurrency_limit_reached","error":"too many requests at once for this workspace: the limit is 2"}', { 'retry-after': '1' }), { continueOnFail: true });
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.match(out.json.error, /429 concurrency_limit_reached: too many requests at once for this workspace: the limit is 2/);
	assert.match(out.json.hint, /requests at once.*Parallel Requests.*Retry-After: 1\./);
});
test('retry: 429 concurrency_limit_reached retried once, also for POST, honouring X-DD-Retry-After-Ms', async () => {
	const c = ctx({ ...GET, method: 'POST', options: {} }, (_req, n) => n === 0 ? router(429, '{"code":"concurrency_limit_reached"}', { 'retry-after': '1', 'x-dd-retry-after-ms': '10' }) : target(200, 'ok'));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
	assert.match(c.calls[1].req.headers['X-DD-Request-Id'], /\.r1$/);
	assert.equal(out.json.body, 'ok');
});
test('retry: 429 waits Retry-After seconds when X-DD-Retry-After-Ms is absent', async () => {
	const c = ctx(GET, (_req, n) => n === 0 ? router(429, '{"code":"concurrency_limit_reached"}', { 'retry-after': '1' }) : target(200, 'ok'));
	const t0 = Date.now();
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
	assert.ok(Date.now() - t0 >= 950);
});
test('retry: 429 without Retry-After is not retried', async () => {
	const c = ctx(GET, router(429, '{"code":"concurrency_limit_reached"}'), { continueOnFail: true });
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
});
test('retry: 429 with Retry-After over 5 s is not retried', async () => {
	const c = ctx(GET, router(429, '{"code":"concurrency_limit_reached"}', { 'retry-after': '10' }), { continueOnFail: true });
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
});
test('retry: 429 twice ends with the 429 error after one retry', async () => {
	const c = ctx(GET, router(429, '{"code":"concurrency_limit_reached"}', { 'x-dd-retry-after-ms': '10' }), { continueOnFail: true });
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 2);
	assert.match(out.json.error, /429 concurrency_limit_reached/);
});
test('target 429 is data, not retried', async () => {
	const c = ctx(GET, target(429, 'slow down', { 'retry-after': '1' }));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	assert.equal(out.json.status, 429);
	assert.equal(out.json.outcome, 'refused');
});

// --- 403 target_blocked (DoubleCrawl restricted list) ---

test('403 target_blocked: restricted-list hint, not retried', async () => {
	const c = ctx({ ...GET, options: {} }, router(403, '{"code":"target_blocked","error":"this domain is on the DoubleCrawl restricted list (government sites)"}'), { continueOnFail: true });
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	assert.match(out.json.error, /403 target_blocked: this domain is on the DoubleCrawl restricted list/);
	assert.match(out.json.hint, /restricted list \(government sites\).*costs nothing.*redirected.*charged.*same answer/);
});
test('403 target_blocked: POST is not retried either', async () => {
	const c = ctx({ ...GET, method: 'POST', options: {} }, router(403, '{"code":"target_blocked"}'), { continueOnFail: true });
	await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
});
test('target 403 is still data, not an error', async () => {
	const c = ctx(GET, target(403, 'forbidden'));
	const [[out]] = await new DoubleCrawl().execute.call(c);
	assert.equal(c.calls.length, 1);
	assert.equal(out.json.status, 403);
	assert.equal(out.json.outcome, 'refused');
	assert.equal(out.json.error, undefined);
});
test('parallel: default is 2', async () => {
	let inFlight = 0, peak = 0;
	const c = ctx(Array.from({ length: 6 }, () => GET), async () => { peak = Math.max(peak, ++inFlight); await wait(5); inFlight--; return target(200, 'ok'); });
	await new DoubleCrawl().execute.call(c);
	assert.equal(peak, 2);
});
