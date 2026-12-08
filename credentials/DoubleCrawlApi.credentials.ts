import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class DoubleCrawlApi implements ICredentialType {
	name = 'doubleCrawlApi';

	displayName = 'DoubleCrawl API';

	icon: Icon = {
		light: 'file:../nodes/DoubleCrawl/doublecrawl.svg',
		dark: 'file:../nodes/DoubleCrawl/doublecrawl.dark.svg',
	};

	documentationUrl = 'https://doublecrawl.com/docs/';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'ddr_...',
			description:
				'Your DoubleCrawl API key (starts with <code>ddr_</code>). Create one at <a href="https://app.doublecrawl.com/keys" target="_blank">app.doublecrawl.com/keys</a>.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	// GET /nodes needs a valid key, answers 401 without one, and costs no credits.
	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://api.doublecrawl.com',
			url: '/nodes',
			method: 'GET',
		},
	};
}
