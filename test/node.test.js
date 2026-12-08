// Runs against the built node: `npm test` builds first.
const { test } = require('node:test');
const assert = require('node:assert');
const { DoubleCrawl } = require('../dist/nodes/DoubleCrawl/DoubleCrawl.node.js');

function ctx(params, response, { continueOnFail = false, type = 'CUSTOM.doubleCrawl' } = {}) {
	const calls = [];
	return {
		calls,
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name, _i, fallback) => (name in params ? params[name] : fallback),
		getNode: () => ({ name: 'DoubleCrawl', type, typeVersion: 1, parameters: {} }),
		continueOnFail: () => continueOnFail,
		helpers: {
			async httpRequestWithAuthentication(cred, req) {
				calls.push({ cred, req });
				return response;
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
