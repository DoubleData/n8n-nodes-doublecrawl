import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { isToolType, NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

// Programmatic style: a non-2xx status from the target site is data, not an error, and the
// outcome lives in response headers; only DoubleCrawl's own errors (x-dd-answered-by) must throw.
// In AI tool mode errors are returned as items so the model can read them.

const API_URL = 'https://api.doublecrawl.com/request';
// DoubleCrawl spends up to 85 s per request; clients should wait 95 s.
const TIMEOUT_MS = 95_000;
// Router codes that describe the target's outcome rather than a failure of the call.
const OUTCOME_CODES = new Set(['target_unreached', 'invalid_target_answer']);

interface FetchOptions {
	body?: string;
	headers?: { header?: Array<{ name: string; value: string }> };
	sessionId?: string;
	maxBodyLength?: number;
	includeHeaders?: boolean;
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
						displayName: 'Session ID',
						name: 'sessionId',
						type: 'string',
						default: '',
						description:
							'Reuse one exit address and browser identity across requests that belong together (cart, login, pagination). 1-128 letters, digits, ".", "_" or "-".',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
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

				const requestHeaders: IDataObject = { 'Content-Type': 'application/json' };
				if (options.sessionId) requestHeaders['X-DD-Session-Id'] = options.sessionId;

				const request: IHttpRequestOptions = {
					method: 'POST',
					url: API_URL,
					headers: requestHeaders,
					body: JSON.stringify(payload),
					encoding: 'text',
					json: false,
					returnFullResponse: true,
					ignoreHttpStatusErrors: true,
					timeout: TIMEOUT_MS,
				};
				const res = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'doubleCrawlApi',
					request,
				)) as FullResponse;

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
					const requestId = header(res, 'x-dd-request-id') ?? null;

					if (answeredBy === 'double-router' && res.statusCode === 502 && OUTCOME_CODES.has(code)) {
						returnData.push({
							json: {
								status: 502,
								outcome: header(res, 'x-dd-target-outcome') ?? 'unreached',
								code,
								requestId,
								body: '',
							},
							pairedItem: { item: i },
						});
						continue;
					}

					const reason =
						typeof errorBody.error === 'string' ? errorBody.error : `HTTP ${res.statusCode}`;
					const retryAfter = header(res, 'retry-after');
					let description = `Answered by ${answeredBy ?? 'a proxy (no X-DD-Answered-By header)'}. Request ID: ${requestId ?? 'n/a'}`;
					if (res.statusCode === 401) {
						description =
							'The API key is missing, unknown or revoked. Check the DoubleCrawl API credential.';
					} else if (res.statusCode === 402) {
						description =
							'No credits left or key cap reached. Top up at app.doublecrawl.com or wait for Retry-After.';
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
					requestId: header(res, 'x-dd-request-id') ?? null,
					body: max > 0 ? text.slice(0, max) : text,
				};
				if (max > 0 && text.length > max) json.truncated = true;
				if (options.includeHeaders) json.headers = res.headers as IDataObject;

				returnData.push({ json, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail() || isToolType(this.getNode().type)) {
					const json: IDataObject = { error: (error as Error).message };
					const hint = (error as NodeApiError).description;
					if (hint) json.hint = hint;
					returnData.push({ json, pairedItem: { item: i } });
					continue;
				}
				throw error instanceof NodeApiError || error instanceof NodeOperationError
					? error
					: new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
