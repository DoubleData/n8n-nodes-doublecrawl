import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import {
	isToolType,
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	sleep,
} from 'n8n-workflow';
import { randomBytes } from 'crypto';

// Programmatic style: a non-2xx status from the target site is data, not an error, and the
// outcome lives in response headers; only DoubleCrawl's own errors (x-dd-answered-by) must throw.
// In AI tool mode errors are returned as items so the model can read them.

const API_URL = 'https://api.doublecrawl.com/request';
// DoubleCrawl spends up to 85 s per request: clients wait at least 90 s, 95 s by default.
const ID = /^[A-Za-z0-9._-]{1,128}$/;
// Router codes that describe the target's outcome rather than a failure of the call.
const OUTCOME_CODES = new Set(['target_unreached', 'invalid_target_answer']);

interface FetchOptions {
	body?: string;
	headers?: { header?: Array<{ name: string; value: string }> };
	sessionId?: string;
	maxBodyLength?: number;
	includeHeaders?: boolean;
	parallelRequests?: number;
	retry?: boolean;
	requestId?: string;
	followRedirects?: boolean;
	format?: 'raw' | 'markdown';
	content?: 'full' | 'main';
	timeout?: number;
}

interface FullResponse {
	statusCode: number;
	headers: Record<string, string | string[] | undefined>;
	body: unknown;
}

function header(res: FullResponse, name: string): string | undefined {
	const v = res.headers[name];
	return Array.isArray(v) ? v[0] : v;
}

// As the SDK: about 1 s with +-20% jitter before the one retry.
const jitter = () => 1000 * (0.8 + Math.random() * 0.4);
// As the SDK: a retry goes out only when it still gets the shortest useful timeout.
const MIN_TIMEOUT_MS = 90_000;

function routerCode(res: FullResponse): string | undefined {
	try {
		const parsed: unknown = JSON.parse(String(res.body));
		return (parsed as { code?: unknown } | null)?.code as string | undefined;
	} catch {
		return undefined;
	}
}

// A failed call that may be sent again: never connected for any method (nothing reached DoubleCrawl),
// or dropped / unanswered for GET and HEAD only. Our own timeout is never retried.
function errorRetryable(error: unknown, idempotent: boolean): boolean {
	for (
		let e = error as
			| { code?: unknown; syscall?: unknown; message?: unknown; cause?: unknown }
			| undefined;
		e && typeof e === 'object';
		e = e.cause as typeof e
	) {
		const code = typeof e.code === 'string' ? e.code : '';
		const message = typeof e.message === 'string' ? e.message : '';
		if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) return true;
		if (code === 'ETIMEDOUT' && (e.syscall === 'connect' || /connect ETIMEDOUT/.test(message)))
			return true;
		if (code === 'ECONNRESET' || /socket hang up/i.test(message)) return idempotent;
		if (e.cause === e) break;
	}
	return false;
}

// The wait before retrying an answer, or null when it must not be retried now. An answer under a
// rotated session is never re-sent (it would go out with a new identity).
function answerRetryDelay(res: FullResponse, idempotent: boolean): number | null {
	if (header(res, 'x-dd-session-state') === 'rotated') return null;
	const answeredBy = header(res, 'x-dd-answered-by');
	const raw = header(res, 'x-dd-retry-after-ms');
	const retryAfterMs = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
	// Too many requests at once: refused before any attempt, so safe to re-send for any method.
	if (
		answeredBy === 'double-router' &&
		res.statusCode === 429 &&
		routerCode(res) === 'concurrency_limit_reached'
	) {
		const seconds = header(res, 'retry-after');
		const delay =
			retryAfterMs ??
			(seconds !== undefined && /^\d+$/.test(seconds) ? Number(seconds) * 1000 : null);
		return delay !== null && delay <= 5000 ? delay : null;
	}
	const retryable =
		(answeredBy === 'double-router' &&
			res.statusCode === 502 &&
			retryAfterMs === 0 &&
			routerCode(res) === 'target_unreached') ||
		(idempotent &&
			((answeredBy === 'double-router' && res.statusCode === 500) ||
				(answeredBy === undefined && res.statusCode >= 500)));
	if (!retryable) return null;
	if (retryAfterMs === undefined) return jitter();
	return retryAfterMs <= 5000 ? retryAfterMs : null;
}

export class DoubleCrawl implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'DoubleCrawl',
		name: 'doubleCrawl',
		icon: { light: 'file:doublecrawl.svg', dark: 'file:doublecrawl.dark.svg' },
		group: ['input'],
		version: [1],
		subtitle: '={{$parameter["url"]}}',
		// The agent's tool description is built from the base node description at runtime
		// (usableAsTool.replacements only reaches the nodes panel), so this text is written for the model.
		description:
			'Fetch a web page through DoubleCrawl and return its status, outcome and body. Use it when a plain fetch fails or is blocked.',
		defaults: {
			name: 'DoubleCrawl',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'doubleCrawlApi',
				required: true,
			},
		],
		properties: [
			// One operation without a Resource: the linter wants an action label, and with no
			// resource n8n's tool description falls back to usableAsTool.replacements.description.
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Fetch Page',
						value: 'fetch',
						description: 'Fetch a web page and return its status, outcome and body',
						action: 'Fetch a page',
					},
				],
				default: 'fetch',
			},
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'https://example.com/',
				description:
					'The absolute http or https URL of the page or API endpoint to fetch, for example https://example.com/',
			},
			{
				displayName: 'Method',
				name: 'method',
				type: 'options',
				required: true,
				options: [
					{ name: 'GET', value: 'GET' },
					{ name: 'POST', value: 'POST' },
				],
				default: 'GET',
				description: 'HTTP method to send to the site. Use GET to read a page.',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Body',
						name: 'body',
						type: 'string',
						typeOptions: { rows: 4 },
						default: '',
						displayOptions: { show: { '/method': ['POST'] } },
						description:
							'Request body to send to the site with POST, as text. Set its Content-Type in Headers.',
					},
					{
						displayName: 'Content',
						name: 'content',
						type: 'options',
						options: [
							{ name: 'Full Page', value: 'full' },
							{
								name: 'Main Content',
								value: 'main',
								description: 'Leaves out menus, header, footer and asides',
							},
						],
						default: 'full',
						description: 'How much of the page to return. Only used when Format is Markdown.',
					},
					{
						displayName: 'Follow Redirects',
						name: 'followRedirects',
						type: 'boolean',
						default: true,
						description:
							'Whether to follow redirects. When off, a 3xx from the site is returned as data.',
					},
					{
						displayName: 'Format',
						name: 'format',
						type: 'options',
						options: [
							{
								name: 'Markdown',
								value: 'markdown',
								description:
									'An HTML page as Markdown, best for AI. Anything else comes back as the site sent it.',
							},
							{ name: 'Raw', value: 'raw', description: 'The body as the site sent it' },
						],
						default: 'raw',
						description: 'What form the page comes back in. Both cost the same.',
					},
					{
						displayName: 'Headers',
						name: 'headers',
						type: 'fixedCollection',
						typeOptions: { multipleValues: true },
						placeholder: 'Add Header',
						default: {},
						description:
							'Request headers for the site, e.g. Accept: application/JSON for APIs or Cookie for a logged-in session',
						options: [
							{
								displayName: 'Header',
								name: 'header',
								values: [
									{
										displayName: 'Name',
										name: 'name',
										type: 'string',
										default: '',
										description: 'Header name, e.g. Accept',
									},
									{
										displayName: 'Value',
										name: 'value',
										type: 'string',
										default: '',
										description: 'Header value, e.g. application/JSON',
									},
								],
							},
						],
					},
					{
						displayName: 'Include Response Headers',
						name: 'includeHeaders',
						type: 'boolean',
						default: false,
						description: "Whether to add the site's response headers to the output",
					},
					{
						displayName: 'Max Body Length',
						name: 'maxBodyLength',
						type: 'number',
						typeOptions: { minValue: 0 },
						default: 50000,
						description:
							'Cut the returned body to this many characters to keep output compact. 0 means no limit.',
					},
					{
						displayName: 'Parallel Requests',
						name: 'parallelRequests',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 50 },
						default: 2,
						description:
							"How many items to fetch at once. Keep it at or below your plan's requests at once (Free 2). Output order matches input order. The first item sets the value.",
					},
					{
						displayName: 'Request ID',
						name: 'requestId',
						type: 'string',
						default: '',
						description:
							'Your own ID for tracing in Request logs. 1-128 letters, digits, ".", "_" or "-". Generated when empty. When several items share the same ID, "." and the item index are appended.',
					},
					{
						displayName: 'Retry',
						name: 'retry',
						type: 'boolean',
						default: true,
						description:
							'Whether to retry once, after about 1 s, when it is safe: the API was unreachable, (for GET) the connection dropped or DoubleCrawl failed internally, or a 429 too many requests at once (after its Retry-After, up to 5 s)',
					},
					{
						displayName: 'Session ID',
						name: 'sessionId',
						type: 'string',
						default: '',
						description:
							'Reuse one exit address and browser identity across requests that belong together (cart, login, pagination). 1-128 letters, digits, ".", "_" or "-".',
					},
					{
						displayName: 'Timeout',
						name: 'timeout',
						type: 'number',
						typeOptions: { minValue: 90, maxValue: 300 },
						default: 95,
						description:
							'Seconds to wait for each request. DoubleCrawl spends up to 85 s per request, so at least 90.',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		// A Request ID repeated across items gets `.<itemIndex>`; IDs that already differ are sent as given.
		const givenIds = items.map(
			(_, j) => (this.getNodeParameter('options', j, {}) as FetchOptions).requestId,
		);

		const fetchItem = async (i: number): Promise<INodeExecutionData> => {
			try {
				const url = this.getNodeParameter('url', i) as string;
				const method = this.getNodeParameter('method', i) as string;
				const options = this.getNodeParameter('options', i, {}) as FetchOptions;
				if (!/^https?:\/\//i.test(url)) {
					throw new NodeOperationError(this.getNode(), `URL must start with http:// or https://`, {
						itemIndex: i,
					});
				}

				const payload: IDataObject = { url, method };
				const siteHeaders: Record<string, string[]> = {};
				for (const { name, value } of options.headers?.header ?? []) {
					if (name) (siteHeaders[name] ??= []).push(value);
				}
				if (Object.keys(siteHeaders).length) payload.headers = siteHeaders;
				if (method === 'POST' && options.body) {
					payload.body = Buffer.from(options.body, 'utf8').toString('base64');
				}

				if (options.followRedirects === false) payload.redirect = 'manual';
				const markdown = options.format === 'markdown';
				if (markdown) {
					payload.format = 'markdown';
					if (options.content === 'main') payload.content = 'main';
				}
				if (options.requestId && !ID.test(options.requestId)) {
					throw new NodeOperationError(
						this.getNode(),
						'Request ID must be 1-128 letters, digits, ".", "_" or "-"',
						{ itemIndex: i },
					);
				}
				const repeated =
					!!options.requestId && givenIds.filter((id) => id === options.requestId).length > 1;
				const suffix = repeated ? `.${i}` : '';
				const requestId = options.requestId
					? options.requestId.slice(0, 128 - suffix.length) + suffix
					: randomBytes(16).toString('hex');
				// One deadline for both attempts, as the SDK.
				const deadline =
					Date.now() + Math.min(300, Math.max(90, Number(options.timeout) || 95)) * 1000;
				let sentId = requestId;

				const send = async (id: string) => {
					sentId = id;
					return (await this.helpers.httpRequestWithAuthentication.call(this, 'doubleCrawlApi', {
						method: 'POST',
						url: API_URL,
						headers: {
							'Content-Type': 'application/json',
							'X-DD-Request-Id': id,
							...(options.sessionId && { 'X-DD-Session-Id': options.sessionId }),
						},
						body: JSON.stringify(payload),
						encoding: 'text',
						json: false,
						returnFullResponse: true,
						ignoreHttpStatusErrors: true,
						timeout: Math.max(1, deadline - Date.now()),
					} as IHttpRequestOptions)) as FullResponse;
				};
				const timeLeftFor = (delay: number) => deadline - Date.now() - delay >= MIN_TIMEOUT_MS;

				// At most one retry, only where it is safe; it goes out on a fresh connection, which is how a
				// dead API server behind the DNS name is skipped. `<id>.r1` marks it in Request logs.
				const retry = options.retry !== false;
				const idempotent = method === 'GET' || method === 'HEAD';
				const retryId = requestId.slice(0, 125) + '.r1';
				let res: FullResponse;
				let retried = false;
				try {
					res = await send(requestId);
				} catch (error) {
					const wait = jitter();
					if (!retry || !errorRetryable(error, idempotent) || !timeLeftFor(wait)) {
						throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
					}
					await sleep(wait);
					res = await send(retryId);
					retried = true;
				}
				const delay = retry && !retried ? answerRetryDelay(res, idempotent) : null;
				if (delay !== null && timeLeftFor(delay)) {
					await sleep(delay);
					res = await send(retryId);
				}

				const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '');
				const answeredBy = header(res, 'x-dd-answered-by');
				if (answeredBy !== 'target') {
					// DoubleCrawl's own error (JSON with code/error), or a proxy in between.
					let parsed: unknown;
					try {
						parsed = JSON.parse(text);
					} catch {
						parsed = undefined;
					}
					const errorBody: JsonObject =
						parsed && typeof parsed === 'object' && !Array.isArray(parsed)
							? (parsed as JsonObject)
							: { error: text.slice(0, 500) };
					const code = typeof errorBody.code === 'string' ? errorBody.code : 'unknown_error';
					const answerId = header(res, 'x-dd-request-id') ?? sentId;

					if (answeredBy === 'double-router' && res.statusCode === 502 && OUTCOME_CODES.has(code)) {
						return {
							json: {
								status: 502,
								outcome: header(res, 'x-dd-target-outcome') ?? 'unreached',
								code,
								requestId: answerId,
								body: '',
							},
							pairedItem: { item: i },
						};
					}

					const reason =
						typeof errorBody.error === 'string' ? errorBody.error : `HTTP ${res.statusCode}`;
					const retryAfter = header(res, 'retry-after');
					let description = `Answered by ${answeredBy ?? 'a proxy (no X-DD-Answered-By header)'}. Request ID: ${answerId}`;
					if (res.statusCode === 401) {
						description =
							'The API key is missing, unknown or revoked. Check the DoubleCrawl API credential.';
					} else if (res.statusCode === 402) {
						description =
							'No credits left or key cap reached. Top up at app.doublecrawl.com or wait for Retry-After.';
					} else if (res.statusCode === 429 && code === 'concurrency_limit_reached') {
						description =
							'Too many requests at once for your plan or this key. Lower Options → Parallel Requests, or raise the limit at app.doublecrawl.com.';
					} else if (res.statusCode === 403 && code === 'target_blocked') {
						description =
							'This domain is on the DoubleCrawl restricted list (government sites). A request to it is not fetched and costs nothing; a URL that redirected to it was fetched and is charged, but its content is withheld. Retrying returns the same answer.';
					}
					if (retryAfter) description += ` Retry-After: ${retryAfter}.`;
					throw new NodeApiError(this.getNode(), errorBody, {
						itemIndex: i,
						httpCode: String(res.statusCode),
						message: `DoubleCrawl ${res.statusCode} ${code}: ${reason}`,
						description,
					});
				}

				const max = options.maxBodyLength ?? 50000;
				const json: IDataObject = {
					status: res.statusCode,
					outcome: header(res, 'x-dd-target-outcome') ?? null,
					requestId: header(res, 'x-dd-request-id') ?? sentId,
					body: max > 0 ? text.slice(0, max) : text,
				};
				if (max > 0 && text.length > max) json.truncated = true;
				if (markdown) {
					// Asking for Markdown never fails: say what the body is, and why it was not converted.
					json.format = header(res, 'x-dd-format') ?? 'raw';
					const reason = header(res, 'x-dd-format-reason');
					if (reason !== undefined) json.formatReason = reason;
				}
				const finalUrl = header(res, 'x-dd-final-url');
				const redirects = Number(header(res, 'x-dd-redirects') ?? NaN);
				if (finalUrl !== undefined) json.finalUrl = finalUrl;
				if (Number.isFinite(redirects)) json.redirects = redirects;
				if (options.includeHeaders) json.headers = res.headers as IDataObject;

				return { json, pairedItem: { item: i } };
			} catch (error) {
				if (this.continueOnFail() || isToolType(this.getNode().type)) {
					const json: IDataObject = { error: (error as Error).message };
					const hint = (error as NodeApiError).description;
					if (hint) json.hint = hint;
					return { json, pairedItem: { item: i } };
				}
				throw error instanceof NodeApiError || error instanceof NodeOperationError
					? error
					: new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		};

		// Inline pool: up to N items in flight, results kept in input order. On the first error that is not
		// turned into data no new item starts; the ones in flight settle, then that first error is thrown.
		const first = this.getNodeParameter('options', 0, {}) as FetchOptions;
		const size = Math.min(50, Math.max(1, Math.floor(Number(first.parallelRequests) || 2)));
		const results: INodeExecutionData[] = new Array(items.length);
		const failures: unknown[] = [];
		let next = 0;
		const worker = async () => {
			while (next < items.length && !failures.length) {
				const i = next++;
				await fetchItem(i).then(
					(out) => (results[i] = out),
					(error: unknown) => failures.push(error),
				);
			}
		};
		await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
		if (failures.length) {
			const error = failures[0];
			throw error instanceof NodeApiError || error instanceof NodeOperationError
				? error
				: new NodeApiError(this.getNode(), error as JsonObject);
		}
		return [results];
	}
}
